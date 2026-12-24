/*
 * PD / KV Cache Calculator
 * Self-contained calculation core. Works in the browser (window.PDCalc) and Node (require).
 *
 * Units:
 *   - GPU memory / model weights / KV capacity are displayed in decimal GB (1 GB = 1e9 bytes)
 *     and, where useful, GiB (1 GiB = 1024^3 bytes).
 *   - KV size is a logical payload estimate. It excludes allocator/page padding and runtime buffers,
 *     just like the KVCache.AI calculator does.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PDCalc = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const GB = 1e9;
  const GIB = 1024 * 1024 * 1024;
  const MIB = 1024 * 1024;

  const DTYPE_BYTES = {
    fp32: 4,
    bf16: 2,
    fp16: 2,
    fp8: 1,
    int8: 1,
    int4: 0.5,
    // Effective bytes for MXFP4-style weights/KV: 4 data bits plus one 8-bit
    // scale per 32 elements (0.5 + 1/32). Models with a different group size
    // should use their own override.
    fp4: 0.53125
  };

  const GPU_PRESETS = {
    h100: { label: 'NVIDIA H100 80GB', memoryGB: 80 },
    h200: { label: 'NVIDIA H200 141GB', memoryGB: 141 },
    b200: { label: 'NVIDIA B200 192GB', memoryGB: 192 },
    gb200: { label: 'NVIDIA GB200 192GB', memoryGB: 192 },
    a100: { label: 'NVIDIA A100 80GB', memoryGB: 80 },
    mi300x: { label: 'AMD MI300X 192GB', memoryGB: 192 },
    h20: { label: 'NVIDIA H20 96GB', memoryGB: 96 },
    custom: { label: 'Custom', memoryGB: 80 }
  };

  const MODEL_PRESETS = {
    llama31_8b: {
      label: 'Llama 3.1 8B Instruct',
      architecture: 'gqa',
      paramsB: 8.03,
      activeParamsB: 8.03,
      layers: 32,
      heads: 32,
      kvHeads: 8,
      headDim: 128,
      kvLoraRank: 0,
      qkRopeDim: 0,
      fullLayers: 32,
      maxContext: 131072,
      weightsDtype: 'bf16',
      kvDtype: 'bf16',
      moe: false
    },
    llama31_70b: {
      label: 'Llama 3.1 70B Instruct',
      architecture: 'gqa',
      paramsB: 70.6,
      activeParamsB: 70.6,
      layers: 80,
      heads: 64,
      kvHeads: 8,
      headDim: 128,
      kvLoraRank: 0,
      qkRopeDim: 0,
      fullLayers: 80,
      maxContext: 131072,
      weightsDtype: 'bf16',
      kvDtype: 'bf16',
      moe: false
    },
    qwen3_32b: {
      label: 'Qwen3 32B',
      architecture: 'gqa',
      paramsB: 32.8,
      activeParamsB: 32.8,
      layers: 64,
      heads: 64,
      kvHeads: 8,
      headDim: 128,
      kvLoraRank: 0,
      qkRopeDim: 0,
      fullLayers: 64,
      maxContext: 40960,
      weightsDtype: 'bf16',
      kvDtype: 'bf16',
      moe: false
    },
    deepseek_v3: {
      label: 'DeepSeek V3 / R1 (MLA, MoE)',
      architecture: 'mla',
      paramsB: 671,
      activeParamsB: 37,
      layers: 61,
      heads: 128,
      kvHeads: 128,
      headDim: 128,
      kvLoraRank: 512,
      qkRopeDim: 64,
      fullLayers: 61,
      maxContext: 163840,
      weightsDtype: 'fp8',
      kvDtype: 'bf16',
      moe: true
    },
    kimi_k31_pro: {
      label: 'Kimi-K3.1-Pro (KDA+DSA+MLA)',
      architecture: 'mla',
      paramsB: 2800,
      activeParamsB: 104,
      layers: 93,
      heads: 96,
      kvHeads: 96,
      headDim: 128,
      kvLoraRank: 512,
      qkRopeDim: 64,
      fullLayers: 24,
      maxContext: 1048576,
      weightsDtype: 'fp4',
      kvDtype: 'fp8',
      moe: true,
      // Packed SGLang FP8 MLA rows use 656 B instead of 576 B; 24 independent
      // indexer layers add 24 * (128 B + 4 B scale).
      extraKvBytes: 5088,
      // KDA fixed state: 69 layers x [(kernel-1) * (q+k+v) * 2 B
      // + recurrent (value_heads * value_dim * key_dim) * 4 B].
      kvFixedBytes: 449372160,
      kvFixedReplicationFactor: 1,
      note: '混合 KDA/DSA/MLA：69 层 KDA + 24 层 gated DSA/MLA。包含约 449 MB/序列的 KDA 固定状态；KV 默认按 FP8 packed MLA + FP8 indexer 估算，权重为 MXFP4 近似。TP>1 时 MLA/indexer 与 KDA state 的复制口径不同，结果仍是近似。'
    },
    kimi_k3: {
      label: 'Kimi-K3 (KDA+MLA)',
      architecture: 'mla',
      paramsB: 2800,
      activeParamsB: 104,
      layers: 93,
      heads: 96,
      kvHeads: 96,
      headDim: 128,
      kvLoraRank: 512,
      qkRopeDim: 64,
      fullLayers: 24,
      maxContext: 1048576,
      weightsDtype: 'fp4',
      kvDtype: 'bf16',
      moe: true,
      // Kimi-K3 uses 69 KDA + 24 gated MLA layers and BF16 KV by default.
      kvFixedBytes: 449372160,
      kvFixedReplicationFactor: 1,
      note: 'Kimi-K3 基座：69 层 KDA + 24 层 gated MLA（没有 DSA indexer）；KV 默认按 BF16，包含约 449 MB/序列的 KDA 固定状态；MXFP4 权重按 0.53 B/参数近似。'
    },
    glm53: {
      label: 'GLM-5.3 (DSA+MLA)',
      architecture: 'mla',
      paramsB: 753,
      activeParamsB: 40,
      layers: 78,
      heads: 64,
      kvHeads: 64,
      headDim: 192,
      kvLoraRank: 512,
      qkRopeDim: 64,
      fullLayers: 78,
      maxContext: 1048576,
      weightsDtype: 'fp8',
      kvDtype: 'bf16',
      moe: true,
      // 21 full indexer layers x 128 dim x 2 B; 57 layers share selections.
      extraKvBytes: 5376,
      note: 'MLA + DSA：78 层 latent KV，21 层独立 indexer 额外计入 5,376 B/token，57 层共享 indexer 不重复分配；权重按 FP8 估计。'
    },
    glm54: {
      label: 'GLM-5.4 (Loop, API-only approx)',
      architecture: 'mla',
      paramsB: 750,
      activeParamsB: 0,
      layers: 78,
      heads: 64,
      kvHeads: 64,
      headDim: 192,
      kvLoraRank: 512,
      qkRopeDim: 64,
      fullLayers: 78,
      maxContext: 1048576,
      weightsDtype: 'fp8',
      kvDtype: 'bf16',
      moe: true,
      extraKvBytes: 5376,
      // Second pass adds only a 128-token local window for the 28 loop layers.
      kvWindowLayers: 28,
      kvWindowTokens: 128,
      note: 'GLM-5.4 目前只有 API，权重/config 未公开。此预设按 GLM-5.3 的 78 层 MLA/DSA 基座 + 28 层循环第二遍的 128-token 局部滑窗近似；全局 sparse KV 与 indexer 复用，实际权重精度与 KV 精度需以官方部署为准。'
    },
    deepseek_v41_flash: {
      label: 'DeepSeek-V4.1-Flash-1017 (shared KV, FP4)',
      architecture: 'mla',
      paramsB: 552,
      activeParamsB: 16,
      layers: 40,
      heads: 64,
      kvHeads: 1,
      headDim: 512,
      kvLoraRank: 512,
      qkRopeDim: 64,
      fullLayers: 40,
      maxContext: 1048576,
      weightsDtype: 'fp8',
      kvDtype: 'fp4',
      moe: true,
      // Shared KV sources: 3 ratios of 2 + 1 ratio of 1 => 2.5 entries/token.
      // Source entry at head_dim=512 FP4 group 16 + 1 B scale = 288 B; indexer
      // entry at 128 dim MXFP4 group 32 + 1 B scale = 68 B.
      // 2.5 * (288 + 68) = 890 B/token; SWA cache excluded.
      kvOverrideBytes: 890,
      note: 'DeepSeek-V4.1-Flash 采用共享 KV source layers（4 个 source，压缩比 2/2/2/1）和 FP4 group-16 scale；官方缓存口径约 890 B/token（含 MXFP4 indexer），默认不含 SWA cache。此处使用 KV 直接 override；改精度或启用 SWA 时请手动调整。权重 config 为 FP8 + expert FP4，这里保守按 FP8 估计。'
    }
  };

  function numberOr(value, fallback) {
    const n = typeof value === 'string' ? parseFloat(value) : Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function nonNegative(value, fallback) {
    const n = numberOr(value, fallback);
    return n > 0 ? n : fallback;
  }

  function normalizeDtype(value, fallback) {
    const v = String(value || '').toLowerCase().replace(/^torch\./, '');
    if (v === 'bfloat16' || v === 'bf16') return 'bf16';
    if (v === 'float16' || v === 'fp16' || v === 'half') return 'fp16';
    if (v === 'float8' || v === 'fp8' || v === 'float8_e4m3' || v === 'float8_e5m2') return 'fp8';
    if (v === 'int8') return 'int8';
    if (v === 'int4') return 'int4';
    if (v === 'fp4' || v === 'mxfp4' || v === 'nvfp4' || v === 'e2m1') return 'fp4';
    if (v === 'float32' || v === 'fp32') return 'fp32';
    return fallback;
  }

  function bytesPerElement(dtype) {
    return DTYPE_BYTES[normalizeDtype(dtype, 'bf16')] || 2;
  }

  function normalizeModel(input) {
    const m = input || {};
    const layers = Math.max(1, Math.floor(numberOr(m.layers, 1)));
    const kvHeads = Math.max(1, Math.floor(numberOr(m.kvHeads, numberOr(m.heads, 1))));
    const headDim = Math.max(1, numberOr(m.headDim, 128));
    return {
      name: m.name || 'Custom model',
      architecture: m.architecture === 'mla' ? 'mla' : 'gqa',
      paramsB: Math.max(0, numberOr(m.paramsB, 0)),
      activeParamsB: Math.max(0, numberOr(m.activeParamsB, numberOr(m.paramsB, 0))),
      layers: layers,
      heads: Math.max(1, Math.floor(numberOr(m.heads, 1))),
      kvHeads: kvHeads,
      headDim: headDim,
      kvLoraRank: Math.max(0, Math.floor(numberOr(m.kvLoraRank, 0))),
      qkRopeDim: Math.max(0, Math.floor(numberOr(m.qkRopeDim, 0))),
      fullLayers: Math.max(0, Math.floor(numberOr(m.fullLayers, layers))),
      maxContext: Math.max(1, Math.floor(numberOr(m.maxContext, 4096))),
      weightsDtype: normalizeDtype(m.weightsDtype, 'bf16'),
      kvDtype: normalizeDtype(m.kvDtype, 'bf16'),
      moe: Boolean(m.moe),
      extraKvBytes: Math.max(0, numberOr(m.extraKvBytes, 0)),
      kvOverrideBytes: Math.max(0, numberOr(m.kvOverrideBytes, 0)),
      kvFixedBytes: Math.max(0, numberOr(m.kvFixedBytes, 0)),
      kvFixedReplicationFactor: Math.max(0, numberOr(m.kvFixedReplicationFactor, 0)),
      kvWindowLayers: Math.max(0, Math.floor(numberOr(m.kvWindowLayers, 0))),
      kvWindowTokens: Math.max(0, Math.floor(numberOr(m.kvWindowTokens, 0))),
      kvTokensPerSequence: Math.max(1, Math.floor(numberOr(m.kvTokensPerSequence, 32768))),
      kvSequences: Math.max(1, Math.floor(numberOr(m.kvSequences, 1)))
    };
  }

  function weightsBytes(model) {
    const m = normalizeModel(model);
    return m.paramsB * 1e9 * bytesPerElement(m.weightsDtype);
  }

  function kvPerToken(model) {
    const m = normalizeModel(model);
    if (m.kvOverrideBytes > 0) {
      return {
        bytes: m.kvOverrideBytes,
        perLayerBytes: null,
        layersUsed: null,
        formula: 'manual override: ' + m.kvOverrideBytes + ' bytes/token',
        override: true
      };
    }

    const kvBytes = bytesPerElement(m.kvDtype);
    const layersUsed = m.fullLayers > 0 ? Math.min(m.fullLayers, m.layers) : m.layers;
    let perLayerBytes;
    let formula;

    if (m.architecture === 'mla') {
      perLayerBytes = (m.kvLoraRank + m.qkRopeDim) * kvBytes;
      formula = layersUsed + ' × (kv_lora_rank ' + m.kvLoraRank + ' + qk_rope_head_dim ' +
        m.qkRopeDim + ') × ' + kvBytes + ' B';
    } else {
      perLayerBytes = 2 * m.kvHeads * m.headDim * kvBytes;
      formula = layersUsed + ' × 2 × ' + m.kvHeads + ' KV heads × ' + m.headDim +
        ' head_dim × ' + kvBytes + ' B';
    }

    return {
      bytes: layersUsed * perLayerBytes + m.extraKvBytes,
      perLayerBytes: perLayerBytes,
      layersUsed: layersUsed,
      formula: formula + (m.extraKvBytes > 0 ? ' + ' + m.extraKvBytes + ' B extra' : ''),
      override: false
    };
  }

  function kvBaseBytesPerLayer(model) {
    const m = normalizeModel(model);
    const kvBytes = bytesPerElement(m.kvDtype);
    if (m.architecture === 'mla') {
      return (m.kvLoraRank + m.qkRopeDim) * kvBytes;
    }
    return 2 * m.kvHeads * m.headDim * kvBytes;
  }

  function kvFixedBytesPerSequence(model) {
    const m = normalizeModel(model);
    const windowBytes = m.kvWindowLayers > 0 && m.kvWindowTokens > 0
      ? m.kvWindowLayers * m.kvWindowTokens * kvBaseBytesPerLayer(m)
      : 0;
    return m.kvFixedBytes + windowBytes;
  }

  function kvSize(model, tokensPerSequence, sequences) {
    const m = normalizeModel(model);
    const tokens = Math.max(1, Math.floor(numberOr(tokensPerSequence, m.kvTokensPerSequence)));
    const seqs = Math.max(1, Math.floor(numberOr(sequences, m.kvSequences)));
    const perToken = kvPerToken(m);
    const fixedBytesPerSequence = kvFixedBytesPerSequence(m);
    const perSequenceBytes = perToken.bytes * tokens + fixedBytesPerSequence;
    return {
      perTokenBytes: perToken.bytes,
      perSequenceBytes: perSequenceBytes,
      totalBytes: perSequenceBytes * seqs,
      fixedBytesPerSequence: fixedBytesPerSequence,
      fixedBytesTotal: fixedBytesPerSequence * seqs,
      tokensPerSequence: tokens,
      sequences: seqs,
      formula: perToken.formula + (fixedBytesPerSequence > 0
        ? ' ; 另加固定每序列 ' + fixedBytesPerSequence + ' B'
        : ''),
      perLayerBytes: perToken.perLayerBytes,
      layersUsed: perToken.layersUsed
    };
  }

  function normalizeWorkload(input) {
    const w = input || {};
    return {
      inputTokens: Math.max(1, numberOr(w.inputTokens, 2000)),
      outputTokens: Math.max(1, numberOr(w.outputTokens, 500)),
      requestRate: Math.max(0, numberOr(w.requestRate, 0)),
      prefillThroughput: Math.max(0, numberOr(w.prefillThroughput, 0)),
      decodeThroughput: Math.max(0, numberOr(w.decodeThroughput, 0)),
      headroomPct: Math.max(0, numberOr(w.headroomPct, 20)),
      networkBandwidthGBps: Math.max(0, numberOr(w.networkBandwidthGBps, 50)),
      ttftMs: Math.max(0, numberOr(w.ttftMs, 600)),
      tpotMs: Math.max(0.1, numberOr(w.tpotMs, 12)),
      kvOverheadPct: Math.max(0, numberOr(w.kvOverheadPct, 10))
    };
  }

  function normalizeHardware(input) {
    const h = input || {};
    return {
      gpuMemGB: Math.max(1, numberOr(h.gpuMemGB, 80)),
      gpusPerNode: Math.max(1, Math.floor(numberOr(h.gpusPerNode, 8))),
      nodes: Math.max(1, Math.floor(numberOr(h.nodes, 1))),
      utilization: Math.min(1, Math.max(0.1, numberOr(h.utilization, 0.9))),
      overheadGB: Math.max(0, numberOr(h.overheadGB, 4)),
      maxTp: Math.max(1, Math.floor(numberOr(h.maxTp, 8))),
      maxPp: Math.max(1, Math.floor(numberOr(h.maxPp, 2))),
      maxNumSeqs: Math.max(0, Math.floor(numberOr(h.maxNumSeqs, 256))),
      weightShardFactor: Math.max(0, numberOr(h.weightShardFactor, 0)),
      kvReplicationFactor: Math.max(0, numberOr(h.kvReplicationFactor, 0))
    };
  }

  function autoKvReplication(model, tp) {
    const m = normalizeModel(model);
    const t = Math.max(1, Math.floor(numberOr(tp, 1)));
    if (m.architecture === 'mla') return t;
    return Math.max(1, t / Math.max(1, m.kvHeads));
  }

  function evaluateParallel(model, hardware, tp, pp, workload) {
    const m = normalizeModel(model);
    const h = normalizeHardware(hardware);
    const w = normalizeWorkload(workload);
    const t = Math.max(1, Math.floor(numberOr(tp, 1)));
    const p = Math.max(1, Math.floor(numberOr(pp, 1)));
    const gpus = t * p;
    const totalWeightsGB = weightsBytes(m) / GB;
    const weightShardFactor = h.weightShardFactor > 0
      ? Math.max(1, h.weightShardFactor)
      : gpus;
    const weightsPerGpuGB = totalWeightsGB / weightShardFactor;
    const usableGB = h.gpuMemGB * h.utilization;
    const freePerGpuGB = usableGB - weightsPerGpuGB - h.overheadGB;
    const totalKvGB = Math.max(0, freePerGpuGB) * gpus;
    const kv = kvPerToken(m);
    const kvOverheadFactor = 1 + w.kvOverheadPct / 100;
    const kvReplicationFactor = h.kvReplicationFactor > 0
      ? Math.max(1, h.kvReplicationFactor)
      : autoKvReplication(m, t);
    const fixedKvBytesPerSequence = kvFixedBytesPerSequence(m);
    const fixedKvReplicationFactor = m.kvFixedReplicationFactor > 0
      ? m.kvFixedReplicationFactor
      : kvReplicationFactor;
    const avgTokens = w.inputTokens + w.outputTokens;
    const kvPerRequestTokenBytes = kv.bytes * kvReplicationFactor * kvOverheadFactor;
    const fixedKvPerRequestBytes = fixedKvBytesPerSequence * fixedKvReplicationFactor * kvOverheadFactor;
    const avgRequestKvBytes = kvPerRequestTokenBytes * avgTokens + fixedKvPerRequestBytes;
    const maxRequestKvBytes = kvPerRequestTokenBytes * m.maxContext + fixedKvPerRequestBytes;
    const maxRequestsAvgRaw = avgRequestKvBytes > 0
      ? (totalKvGB * GB) / avgRequestKvBytes
      : null;
    const maxRequestsMaxRaw = maxRequestKvBytes > 0
      ? (totalKvGB * GB) / maxRequestKvBytes
      : null;
    const seqCap = h.maxNumSeqs > 0 ? h.maxNumSeqs : Infinity;
    const maxRequestsAvg = maxRequestsAvgRaw === null ? null : Math.min(maxRequestsAvgRaw, seqCap);
    const maxRequestsMax = maxRequestsMaxRaw === null ? null : Math.min(maxRequestsMaxRaw, seqCap);
    const warnings = [];

    if (m.architecture !== 'mla' && t > m.kvHeads) {
      warnings.push('TP 大于 KV head 数：KV 需要复制，自动按 ×' + kvReplicationFactor.toFixed(2) + ' 计入每请求显存。');
    }
    if (t > 1 && m.heads % t !== 0) {
      warnings.push('TP 不整除 attention heads，需确认框架是否支持。');
    }
    if (m.architecture !== 'mla' && t > 1 && t <= m.kvHeads && m.kvHeads % t !== 0) {
      warnings.push('TP 不整除 KV heads，KV head 的复制/填充方式会显著影响显存。');
    }
    if (p > 1 && m.layers % p !== 0) {
      warnings.push('PP 不整除层数，需确认框架是否支持。');
    }
    if (p > m.layers) {
      warnings.push('PP 大于层数，配置不可用。');
    }
    if (gpus > h.gpusPerNode) {
      warnings.push('单实例跨节点；TP 应尽量留在 NVLink 域内，跨节点 PP 需评估通信。');
    }
    if (m.moe) {
      warnings.push('MoE 模型通常需要 EP/DP-attention；自动模式仍按 TP×PP 均匀切权重，仅作容量近似。请用高级“权重切分因子 / KV 复制因子”覆盖。');
    }
    if (m.architecture === 'mla') {
      warnings.push('MLA 自动假设 KV latent 在 TP 间复制（复制因子=' + kvReplicationFactor + '）；若使用 attention DP/EP，请用高级 KV 复制因子覆盖。');
    }
    if (h.weightShardFactor > 0) {
      warnings.push('已使用手动“权重切分因子”= ' + weightShardFactor + '（自动值为 TP×PP=' + gpus + '）。');
    }
    if (h.kvReplicationFactor > 0) {
      warnings.push('已使用手动“KV 复制因子”= ' + kvReplicationFactor + '。');
    }
    if (weightShardFactor > gpus) {
      warnings.push('权重切分因子大于本实例 GPU 数，请确认口径是否一致。');
    }
    if (freePerGpuGB < 0) {
      warnings.push('当前 TP/PP 下，权重加运行时开销已经超过单卡显存预算。');
    }
    if (fixedKvBytesPerSequence > 0) {
      warnings.push('模型包含每序列固定状态/局部窗口（' + (fixedKvBytesPerSequence / 1e6).toFixed(1) +
        ' MB/序列）；并发不再与上下文长度成反比，切换 tokens/请求长度时需重新看容量。');
    }

    return {
      tp: t,
      pp: p,
      gpusPerInstance: gpus,
      nodesPerInstance: gpus / h.gpusPerNode,
      weightsTotalGB: totalWeightsGB,
      weightsPerGpuGB: weightsPerGpuGB,
      weightShardFactor: weightShardFactor,
      usableGB: usableGB,
      freePerGpuGB: freePerGpuGB,
      totalKvGB: totalKvGB,
      kvReplicationFactor: kvReplicationFactor,
      kvOverheadPct: w.kvOverheadPct,
      kvPerRequestTokenBytes: kvPerRequestTokenBytes,
      kvFixedBytesPerSequence: fixedKvBytesPerSequence,
      fixedKvReplicationFactor: fixedKvReplicationFactor,
      fixedKvPerRequestBytes: fixedKvPerRequestBytes,
      maxNumSeqs: h.maxNumSeqs,
      fits: freePerGpuGB >= 0,
      maxRequestsAvgRaw: maxRequestsAvgRaw,
      maxRequestsAvg: maxRequestsAvg,
      maxRequestsMaxContextRaw: maxRequestsMaxRaw,
      maxRequestsMaxContext: maxRequestsMax,
      concurrencyCapped: maxRequestsAvgRaw !== null && maxRequestsAvgRaw > seqCap,
      warnings: warnings,
      kvBytesPerToken: kv.bytes
    };
  }

  function enumerateParallelConfigs(model, hardware, workload, options) {
    const h = normalizeHardware(hardware);
    const o = options || {};
    const maxTp = Math.max(1, Math.floor(numberOr(o.maxTp, h.maxTp)));
    const maxPp = Math.max(1, Math.floor(numberOr(o.maxPp, h.maxPp)));
    const tps = [1, 2, 4, 8, 16, 32, 64].filter(function (v) { return v <= maxTp; });
    const pps = [1, 2, 4, 8, 16].filter(function (v) { return v <= maxPp; });
    if (tps.indexOf(maxTp) === -1) tps.push(maxTp);
    if (pps.indexOf(maxPp) === -1) pps.push(maxPp);

    const rows = [];
    tps.sort(function (a, b) { return a - b; }).forEach(function (tp) {
      pps.sort(function (a, b) { return a - b; }).forEach(function (pp) {
        const row = evaluateParallel(model, h, tp, pp, workload);
        row.warnings = row.warnings.slice();
        rows.push(row);
      });
    });

    rows.sort(function (a, b) {
      return a.gpusPerInstance - b.gpusPerInstance || a.tp - b.tp || a.pp - b.pp;
    });
    return rows;
  }

  function ratioText(p, d) {
    if (!(p > 0) || !(d > 0)) return '—';
    const total = p + d;
    return (100 * p / total).toFixed(1) + '% : ' + (100 * d / total).toFixed(1) + '%';
  }

  function nodesForInstances(instances, gpusPerInstance, gpusPerNode) {
    if (instances === null || instances === undefined) return null;
    return Math.ceil(instances * gpusPerInstance / Math.max(1, gpusPerNode));
  }

  function computePD(model, hardware, workload, selected) {
    const m = normalizeModel(model);
    const h = normalizeHardware(hardware);
    const w = normalizeWorkload(workload);
    const sel = evaluateParallel(m, h, selected && selected.tp, selected && selected.pp, w);
    const kv = kvPerToken(m);
    const factor = 1 + w.headroomPct / 100;
    const canRatio = w.prefillThroughput > 0 && w.decodeThroughput > 0;
    const pRatioPart = canRatio ? w.inputTokens / w.prefillThroughput : null;
    const dRatioPart = canRatio ? w.outputTokens / w.decodeThroughput : null;
    const usingExampleThroughput = canRatio &&
      w.prefillThroughput === 20000 && w.decodeThroughput === 2000;
    const ratio = canRatio
      ? ratioText(pRatioPart, dRatioPart)
      : '—';
    const pNeeded = canRatio && w.requestRate > 0 ? w.requestRate * w.inputTokens / w.prefillThroughput : null;
    const dNeeded = canRatio && w.requestRate > 0 ? w.requestRate * w.outputTokens / w.decodeThroughput : null;
    const pProvisioned = pNeeded === null ? null : pNeeded * factor;
    const dProvisioned = dNeeded === null ? null : dNeeded * factor;
    const pInstances = pProvisioned === null ? null : Math.ceil(pProvisioned);
    const dInstances = dProvisioned === null ? null : Math.ceil(dProvisioned);
    const pInstancesRatio = pInstances !== null && dInstances !== null &&
      pInstances + dInstances > 0
      ? ratioText(pInstances, dInstances)
      : '—';
    const pGpus = pInstances === null ? null : pInstances * sel.gpusPerInstance;
    const dGpus = dInstances === null ? null : dInstances * sel.gpusPerInstance;
    const totalGpus = pGpus === null ? null : pGpus + dGpus;
    const pNodes = nodesForInstances(pInstances, sel.gpusPerInstance, h.gpusPerNode);
    const dNodes = nodesForInstances(dInstances, sel.gpusPerInstance, h.gpusPerNode);
    const totalNodes = pNodes === null ? null : pNodes + dNodes;
    const pNodesRatio = pNodes !== null && dNodes !== null && pNodes + dNodes > 0
      ? ratioText(pNodes, dNodes)
      : '—';
    const transferBytes = kv.bytes * w.inputTokens + kvFixedBytesPerSequence(m);
    const transferMs = w.networkBandwidthGBps > 0
      ? transferBytes / (w.networkBandwidthGBps * GB) * 1000
      : null;
    const prefillMs = w.prefillThroughput > 0 ? w.inputTokens / w.prefillThroughput * 1000 : null;
    const transferRatio = transferMs !== null && prefillMs !== null && prefillMs > 0 ? transferMs / prefillMs : null;
    const warnings = sel.warnings.slice();

    if (w.inputTokens + w.outputTokens > m.maxContext) {
      warnings.push('平均输入+输出长度超过模型 maxContext，需调整上下文或分段。');
    }
    if (!canRatio) {
      warnings.push('填写 P/D 单实例实测吞吐（tokens/s）后才能计算 P:D 配比；本工具不会猜吞吐。');
    }
    if (usingExampleThroughput) {
      warnings.push('当前 C_P=20000、C_D=2000 仍是示例占位值；P:D=' + ratio +
        ' 是这对值的连续需求比，不是模型默认配比，也不等于最终取整节点比。Kimi K3 等大模型请填入目标并发/SLO 下的实测吞吐。');
    }
    if (pNeeded === null && w.requestRate <= 0 && canRatio) {
      warnings.push('填写平均请求速率后，才会给出实例数和节点数。');
    }
    if (totalNodes !== null && totalNodes > h.nodes) {
      warnings.push('按当前吞吐和余量估算，需要约 ' + totalNodes + ' 个节点，超过设置的可用节点数 ' + h.nodes + '。');
    }
    if (transferRatio !== null && transferRatio > 0.2) {
      warnings.push('KV 传输时间超过单实例 prefill 时间的 20%，PD 分离收益可能被网络抵消，请检查带宽或考虑 colocate。');
    }

    return {
      selected: sel,
      ratio: ratio,
      pRatioPart: pRatioPart,
      dRatioPart: dRatioPart,
      pInstancesRatio: pInstancesRatio,
      usingExampleThroughput: usingExampleThroughput,
      canRatio: canRatio,
      pNeeded: pNeeded,
      dNeeded: dNeeded,
      pProvisioned: pProvisioned,
      dProvisioned: dProvisioned,
      pInstances: pInstances,
      dInstances: dInstances,
      pGpus: pGpus,
      dGpus: dGpus,
      totalGpus: totalGpus,
      pNodes: pNodes,
      dNodes: dNodes,
      totalNodes: totalNodes,
      pNodesRatio: pNodesRatio,
      transferBytes: transferBytes,
      transferMs: transferMs,
      prefillMs: prefillMs,
      transferRatio: transferRatio,
      warnings: warnings
    };
  }

  function normalizeNetwork(input) {
    const n = input || {};
    const nicsPerNode = Math.max(1, Math.floor(numberOr(n.nicsPerNode, 8)));
    const storeNicsPerNode = Math.min(nicsPerNode, Math.max(0, Math.floor(numberOr(n.storeNicsPerNode, 0))));
    return {
      nicSpeedGbps: Math.max(1, numberOr(n.nicSpeedGbps, 400)),
      nicEfficiencyPct: Math.min(100, Math.max(1, numberOr(n.nicEfficiencyPct, 85))),
      nicsPerNode: nicsPerNode,
      storeNicsPerNode: storeNicsPerNode,
      pdNicsPerNode: nicsPerNode - storeNicsPerNode,
      storeTrafficGBpsPerNode: Math.max(0, numberOr(n.storeTrafficGBpsPerNode, 0)),
      numaDomains: Math.max(1, Math.floor(numberOr(n.numaDomains, 2))),
      gpusPerNuma: Math.max(1, Math.floor(numberOr(n.gpusPerNuma, 4))),
      nicsPerNuma: Math.max(0, Math.floor(numberOr(n.nicsPerNuma, 4))),
      numaPenaltyPct: Math.min(90, Math.max(0, numberOr(n.numaPenaltyPct, 10))),
      nvlDomainGpus: Math.max(1, Math.floor(numberOr(n.nvlDomainGpus, 8))),
      oversubscription: Math.max(1, numberOr(n.oversubscription, 1))
    };
  }

  function computeNetwork(model, hardware, workload, network, selected, pd) {
    const m = normalizeModel(model);
    const h = normalizeHardware(hardware);
    const w = normalizeWorkload(workload);
    const n = normalizeNetwork(network);
    const sel = (pd && pd.selected) ? pd.selected : evaluateParallel(m, h, selected && selected.tp, selected && selected.pp, w);
    const kv = kvPerToken(m);
    const kvOverheadFactor = 1 + w.kvOverheadPct / 100;
    const nicGBps = n.nicSpeedGbps / 8 * (n.nicEfficiencyPct / 100);
    const totalNodeBandwidthGBps = n.nicsPerNode * nicGBps;
    const pdDedicatedBandwidthGBps = n.pdNicsPerNode * nicGBps;
    const storeDedicatedBandwidthGBps = n.storeNicsPerNode * nicGBps;
    const sharedNic = n.storeNicsPerNode === 0;
    const fixedKvBytesPerSequence = kvFixedBytesPerSequence(m);
    const transferPerRequestBytes = (kv.bytes * w.inputTokens + fixedKvBytesPerSequence) * kvOverheadFactor;
    const pdTrafficGBps = w.requestRate > 0
      ? w.requestRate * transferPerRequestBytes / GB
      : 0;
    const pNodes = pd && pd.pNodes ? pd.pNodes : null;
    const pdTrafficPerPNodeGBps = pNodes ? pdTrafficGBps / pNodes : null;
    let pdEffectiveNodeBandwidthGBps;
    let storeEffectiveNodeBandwidthGBps;
    const warnings = [];

    if (sharedNic) {
      pdEffectiveNodeBandwidthGBps = Math.max(0, totalNodeBandwidthGBps - n.storeTrafficGBpsPerNode);
      storeEffectiveNodeBandwidthGBps = totalNodeBandwidthGBps;
    } else {
      pdEffectiveNodeBandwidthGBps = pdDedicatedBandwidthGBps;
      storeEffectiveNodeBandwidthGBps = storeDedicatedBandwidthGBps;
    }

    const pdPerGpuBandwidthGBps = pdEffectiveNodeBandwidthGBps / h.gpusPerNode;
    const instanceBandwidthGBps = pdPerGpuBandwidthGBps * sel.gpusPerInstance;
    const numaSpans = sel.gpusPerInstance > n.gpusPerNuma;
    const numaPenaltyFactor = numaSpans ? 1 - n.numaPenaltyPct / 100 : 1;
    const fabricOversubscription = n.oversubscription;
    const instanceBandwidthAfterNumaGBps = instanceBandwidthGBps * numaPenaltyFactor / fabricOversubscription;
    const nvlSpan = sel.tp > n.nvlDomainGpus;
    const kvTransferMs = instanceBandwidthAfterNumaGBps > 0
      ? transferPerRequestBytes / (instanceBandwidthAfterNumaGBps * GB) * 1000
      : null;
    const storeTraffic = n.storeTrafficGBpsPerNode;
    const pdTrafficUtilization = pdTrafficPerPNodeGBps !== null && pdEffectiveNodeBandwidthGBps > 0
      ? pdTrafficPerPNodeGBps / pdEffectiveNodeBandwidthGBps
      : null;
    const storeTrafficUtilization = storeTraffic > 0
      ? (sharedNic
        ? storeTraffic / totalNodeBandwidthGBps
        : (storeDedicatedBandwidthGBps > 0 ? storeTraffic / storeDedicatedBandwidthGBps : null))
      : null;

    if (sharedNic && storeTraffic > 0) {
      warnings.push('PD 与 Mooncake Store 共用 NIC：Store 实测流量会占用 PD 带宽；生产建议使用独立 NIC + 独立 Transfer Engine。');
    }
    if (sharedNic && storeTraffic > totalNodeBandwidthGBps) {
      warnings.push('Store 流量已超过单节点 NIC 总带宽，PD/Store 都会严重拥塞。');
    }
    if (!sharedNic && storeTraffic > storeDedicatedBandwidthGBps) {
      warnings.push('Store 流量超过专用 Store NIC 带宽。');
    }
    if (pdTrafficUtilization !== null && pdTrafficUtilization > 0.8) {
      warnings.push('PD 流量已超过可用 NIC 带宽的 80%，KV transfer 可能出现长尾。');
    }
    if (n.pdNicsPerNode < 1) {
      warnings.push('PD 没有可用 NIC；请增加 NIC 或减少专用 Store NIC。');
    }
    if (h.gpusPerNode !== n.numaDomains * n.gpusPerNuma) {
      warnings.push('GPU/NUMA 划分与每节点 GPU 数不一致，请确认实际 GPU-NUMA 拓扑。');
    }
    if (n.nicsPerNode !== n.numaDomains * n.nicsPerNuma) {
      warnings.push('NIC/NUMA 划分与每节点 NIC 数不一致，请确认实际 NIC-NUMA 绑定。');
    }
    if (numaSpans) {
      warnings.push('一个实例跨越多个 NUMA 域，带宽按 ' + n.numaPenaltyPct + '% 的 NUMA 惩罚折算；需核对 NIC/GPU 亲和性。');
    }
    if (nvlSpan) {
      warnings.push('TP 超过 NVLink 域大小（' + n.nvlDomainGpus + '），跨域 TP 通常效率会明显下降。');
    }

    return {
      nicGBps: nicGBps,
      totalNodeBandwidthGBps: totalNodeBandwidthGBps,
      pdDedicatedNics: n.pdNicsPerNode,
      storeNicsPerNode: n.storeNicsPerNode,
      pdDedicatedBandwidthGBps: pdDedicatedBandwidthGBps,
      storeDedicatedBandwidthGBps: storeDedicatedBandwidthGBps,
      sharedNic: sharedNic,
      storeTrafficGBpsPerNode: storeTraffic,
      pdTrafficGBps: pdTrafficGBps,
      pdTrafficPerPNodeGBps: pdTrafficPerPNodeGBps,
      fixedKvBytesPerSequence: fixedKvBytesPerSequence,
      pdEffectiveNodeBandwidthGBps: pdEffectiveNodeBandwidthGBps,
      storeEffectiveNodeBandwidthGBps: storeEffectiveNodeBandwidthGBps,
      pdPerGpuBandwidthGBps: pdPerGpuBandwidthGBps,
      instanceBandwidthGBps: instanceBandwidthGBps,
      instanceBandwidthAfterNumaGBps: instanceBandwidthAfterNumaGBps,
      kvTransferMs: kvTransferMs,
      pdTrafficUtilization: pdTrafficUtilization,
      storeTrafficUtilization: storeTrafficUtilization,
      numaSpans: numaSpans,
      nvlSpan: nvlSpan,
      numaDomains: n.numaDomains,
      gpusPerNuma: n.gpusPerNuma,
      nicsPerNuma: n.nicsPerNuma,
      nvlDomainGpus: n.nvlDomainGpus,
      oversubscription: n.oversubscription,
      fabricOversubscription: fabricOversubscription,
      nicSpeedGbps: n.nicSpeedGbps,
      nicEfficiencyPct: n.nicEfficiencyPct,
      warnings: warnings
    };
  }

  function computeLittle(model, hardware, workload, pd, selected) {
    const m = normalizeModel(model);
    const h = normalizeHardware(hardware);
    const w = normalizeWorkload(workload);
    const sel = (pd && pd.selected) ? pd.selected : evaluateParallel(m, h, selected && selected.tp, selected && selected.pp, w);
    const kv = kvPerToken(m);
    const averageLatencySec = (w.ttftMs + w.outputTokens * w.tpotMs) / 1000;
    const prefillInflight = w.requestRate * w.ttftMs / 1000;
    const decodeInflight = w.requestRate * w.outputTokens * w.tpotMs / 1000;
    const inflightRequests = prefillInflight + decodeInflight;
    const kvPerRequestBytes = kv.bytes * sel.kvReplicationFactor *
      (1 + w.kvOverheadPct / 100) * (w.inputTokens + w.outputTokens) +
      sel.fixedKvPerRequestBytes;
    const decodeKvGB = decodeInflight * kvPerRequestBytes / GB;
    const kvCapacityPerInstanceGB = sel.totalKvGB;
    const kvBoundDInstances = kvCapacityPerInstanceGB > 0
      ? Math.ceil(decodeKvGB / kvCapacityPerInstanceGB)
      : null;
    const concurrencyBoundDInstances = sel.maxRequestsAvg > 0
      ? Math.ceil(decodeInflight / sel.maxRequestsAvg)
      : null;
    const pInstances = pd ? pd.pInstances : null;
    const dInstances = pd ? pd.dInstances : null;
    const pCapacityTps = pInstances !== null && w.prefillThroughput > 0
      ? pInstances * w.prefillThroughput
      : null;
    const dCapacityTps = dInstances !== null && w.decodeThroughput > 0
      ? dInstances * w.decodeThroughput
      : null;
    const requiredP = w.requestRate * w.inputTokens;
    const requiredD = w.requestRate * w.outputTokens;
    const pUtilization = pCapacityTps !== null && pCapacityTps > 0 ? requiredP / pCapacityTps : null;
    const dUtilization = dCapacityTps !== null && dCapacityTps > 0 ? requiredD / dCapacityTps : null;
    const warnings = [];

    if (w.requestRate <= 0) {
      warnings.push('填写平均请求速率 R 后，Little\'s Law 才能给出在途请求和 KV 需求。');
    }
    if (pInstances === null || dInstances === null) {
      warnings.push('缺少 P/D 实例数；请填写实测 C_P / C_D 和请求速率，才能检查吞吐与排队余量。');
    }
    if (pUtilization !== null && pUtilization > 0.8) {
      warnings.push('P 池利用率超过 80%，TTFT 抖动/排队风险上升。');
    }
    if (dUtilization !== null && dUtilization > 0.8) {
      warnings.push('D 池利用率超过 80%，TPOT 抖动/排队风险上升。');
    }
    if (concurrencyBoundDInstances !== null && dInstances !== null && concurrencyBoundDInstances > dInstances) {
      warnings.push('按 Little\'s Law 的在途解码请求计算，当前 D 实例数不足以容纳这些并发序列。');
    }
    if (kvBoundDInstances !== null && dInstances !== null && kvBoundDInstances > dInstances) {
      warnings.push('按完整上下文 KV 需求计算，当前 D 实例的 KV 容量不足以容纳在途解码序列。');
    }
    if (w.inputTokens + w.outputTokens > m.maxContext) {
      warnings.push('平均输入+输出长度超过 maxContext，Little\'s Law 的 KV 估算会失真。');
    }

    return {
      averageLatencySec: averageLatencySec,
      prefillInflight: prefillInflight,
      decodeInflight: decodeInflight,
      inflightRequests: inflightRequests,
      kvPerRequestBytes: kvPerRequestBytes,
      fixedKvPerRequestBytes: sel.fixedKvPerRequestBytes,
      decodeKvGB: decodeKvGB,
      kvCapacityPerInstanceGB: kvCapacityPerInstanceGB,
      kvBoundDInstances: kvBoundDInstances,
      concurrencyBoundDInstances: concurrencyBoundDInstances,
      pCapacityTps: pCapacityTps,
      dCapacityTps: dCapacityTps,
      requiredP: requiredP,
      requiredD: requiredD,
      pUtilization: pUtilization,
      dUtilization: dUtilization,
      warnings: warnings
    };
  }

  function computePlacement(input) {
    const p = input || {};
    const nodes = Math.max(1, Math.floor(numberOr(p.storeNodes, 64)));
    const blocks = Math.max(1, Math.floor(numberOr(p.blocksPerRequest, 256)));
    const localCapacity = Math.max(1, Math.floor(numberOr(p.localCapacityBlocks, 64)));
    const failedNodes = Math.min(nodes, Math.max(0, Math.floor(numberOr(p.failedNodes, 1))));
    const randomDistinct = nodes * (1 - Math.pow((nodes - 1) / nodes, blocks));
    const randomAffected = failedNodes === 0
      ? 0
      : 1 - Math.pow((nodes - failedNodes) / nodes, blocks);
    const localDistinct = Math.min(nodes, Math.ceil(blocks / localCapacity));
    const localAffected = failedNodes === 0
      ? 0
      : Math.min(1, localDistinct * failedNodes / nodes);
    const randomRemoteFraction = 1 - 1 / nodes;
    const localRemoteFraction = Math.max(0, 1 - Math.min(blocks, localCapacity) / blocks);
    const warnings = [];
    if (blocks > nodes * localCapacity) {
      warnings.push('请求的块数超过所有 Store 节点的本地容量总和，local-first 也会溢出全部节点。');
    }
    if (failedNodes === 0) {
      warnings.push('失败节点数为 0，受影响比例为 0。');
    }

    return {
      storeNodes: nodes,
      blocksPerRequest: blocks,
      localCapacityBlocks: localCapacity,
      failedNodes: failedNodes,
      randomDistinct: randomDistinct,
      localDistinct: localDistinct,
      randomAffected: randomAffected,
      localAffected: localAffected,
      randomRemoteFraction: randomRemoteFraction,
      localRemoteFraction: localRemoteFraction,
      warnings: warnings
    };
  }

  function pickNumber(obj, keys) {
    for (let i = 0; i < keys.length; i++) {
      const v = obj && obj[keys[i]];
      if (v !== undefined && v !== null && Number.isFinite(Number(v))) {
        return Number(v);
      }
    }
    return null;
  }

  function parseConfigJSON(text) {
    let raw;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new Error('不是合法的 JSON 文件：' + err.message);
    }
    if (!raw || typeof raw !== 'object') {
      throw new Error('config.json 内容不是对象');
    }

    // Multimodal checkpoints often put the language model fields under text_config.
    const cfg = (raw.text_config && typeof raw.text_config === 'object')
      ? Object.assign({}, raw, raw.text_config)
      : raw;

    const layers = pickNumber(cfg, ['num_hidden_layers', 'n_layer', 'num_layers']);
    const heads = pickNumber(cfg, ['num_attention_heads', 'n_head']);
    const kvHeads = pickNumber(cfg, ['num_key_value_heads', 'num_kv_heads']) || heads;
    const hidden = pickNumber(cfg, ['hidden_size', 'n_embd', 'd_model']);
    const headDim = pickNumber(cfg, ['head_dim']) || (heads && hidden ? hidden / heads : null);
    const kvLoraRank = pickNumber(cfg, ['kv_lora_rank']) || 0;
    const qkRopeDim = pickNumber(cfg, ['qk_rope_head_dim']) || 0;
    const maxContext = pickNumber(cfg, ['max_position_embeddings', 'max_seq_len', 'seq_length', 'n_positions', 'max_model_len']);
    const params = pickNumber(cfg, ['num_parameters', 'num_params']);
    const rawDtype = cfg.torch_dtype || cfg.dtype || (raw.torch_dtype || raw.dtype);
    const weightsDtype = normalizeDtype(rawDtype, null);
    const layerTypes = Array.isArray(cfg.layer_types) ? cfg.layer_types : null;
    let fullLayers = layers;
    if (layerTypes && layerTypes.length) {
      const fullCount = layerTypes.filter(function (t) {
        return t === 'full_attention' || t === 'full' || t === 'full_attention_layer';
      }).length;
      if (fullCount > 0) fullLayers = fullCount;
    }

    const patch = {};
    if (layers !== null) patch.layers = Math.max(1, Math.floor(layers));
    if (heads !== null) patch.heads = Math.max(1, Math.floor(heads));
    if (kvHeads !== null) patch.kvHeads = Math.max(1, Math.floor(kvHeads));
    if (headDim !== null) patch.headDim = Math.max(1, Math.floor(headDim));
    if (layers !== null) patch.fullLayers = Math.max(1, Math.floor(fullLayers));
    if (maxContext !== null) patch.maxContext = Math.max(1, Math.floor(maxContext));
    if (weightsDtype) patch.weightsDtype = weightsDtype;
    if (params !== null) patch.paramsB = Math.max(0, params / 1e9);
    if (kvLoraRank > 0) {
      patch.architecture = 'mla';
      patch.kvLoraRank = Math.floor(kvLoraRank);
      patch.qkRopeDim = Math.floor(qkRopeDim);
    } else {
      patch.architecture = 'gqa';
    }
    patch.moe = Boolean(pickNumber(cfg, ['num_experts', 'n_routed_experts', 'num_local_experts', 'n_experts']) > 1);

    const warnings = [];
    if (layers === null || heads === null) {
      warnings.push('config.json 中缺少层数或 attention heads，请手动补全模型结构。');
    }
    if (cfg.use_sliding_window || cfg.sliding_window || (layerTypes && layerTypes.length && fullLayers < layers)) {
      warnings.push('检测到滑动窗口/混合注意力；基础 GQA/MLA 公式可能不完整，可用 extra KV bytes 或手动覆盖 KV/token 修正。');
    }
    if (params === null) {
      warnings.push('config.json 通常不含总参数量，请手动填写总参数量（B）后再计算权重显存。');
    }
    if (patch.moe) {
      warnings.push('这是 MoE 配置；total params 用于权重显存，EP/DP 并行需要单独规划。');
    }
    const modelType = cfg.model_type || raw.model_type || '';
    const name = raw._name_or_path || raw.name || modelType || 'Uploaded model';

    return { patch: patch, warnings: warnings, name: String(name).split('/').pop() };
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return '—';
    const abs = Math.abs(bytes);
    if (abs >= GIB) {
      return (bytes / GIB).toFixed(2) + ' GiB (' + (bytes / GB).toFixed(2) + ' GB)';
    }
    if (abs >= MIB) {
      return (bytes / MIB).toFixed(2) + ' MiB (' + (bytes / 1e6).toFixed(2) + ' MB)';
    }
    return (bytes / 1024).toFixed(1) + ' KiB';
  }

  function formatGB(bytes) {
    if (!Number.isFinite(bytes)) return '—';
    return (bytes / GB).toFixed(2) + ' GB';
  }

  function formatCount(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return '—';
    if (value >= 1000) return Math.round(value).toLocaleString('en-US');
    return value.toFixed(1).replace(/\.0$/, '');
  }

  return {
    GB: GB,
    GIB: GIB,
    DTYPE_BYTES: DTYPE_BYTES,
    GPU_PRESETS: GPU_PRESETS,
    MODEL_PRESETS: MODEL_PRESETS,
    normalizeDtype: normalizeDtype,
    normalizeModel: normalizeModel,
    normalizeWorkload: normalizeWorkload,
    normalizeHardware: normalizeHardware,
    normalizeNetwork: normalizeNetwork,
    weightsBytes: weightsBytes,
    kvPerToken: kvPerToken,
    kvFixedBytesPerSequence: kvFixedBytesPerSequence,
    kvSize: kvSize,
    evaluateParallel: evaluateParallel,
    enumerateParallelConfigs: enumerateParallelConfigs,
    computePD: computePD,
    computeNetwork: computeNetwork,
    computeLittle: computeLittle,
    computePlacement: computePlacement,
    autoKvReplication: autoKvReplication,
    parseConfigJSON: parseConfigJSON,
    ratioText: ratioText,
    formatBytes: formatBytes,
    formatGB: formatGB,
    formatCount: formatCount
  };
});
