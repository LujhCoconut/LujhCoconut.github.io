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
    int4: 0.5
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

  function kvSize(model, tokensPerSequence, sequences) {
    const m = normalizeModel(model);
    const tokens = Math.max(1, Math.floor(numberOr(tokensPerSequence, m.kvTokensPerSequence)));
    const seqs = Math.max(1, Math.floor(numberOr(sequences, m.kvSequences)));
    const perToken = kvPerToken(m);
    return {
      perTokenBytes: perToken.bytes,
      perSequenceBytes: perToken.bytes * tokens,
      totalBytes: perToken.bytes * tokens * seqs,
      tokensPerSequence: tokens,
      sequences: seqs,
      formula: perToken.formula,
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
      networkBandwidthGBps: Math.max(0, numberOr(w.networkBandwidthGBps, 50))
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
      maxPp: Math.max(1, Math.floor(numberOr(h.maxPp, 2)))
    };
  }

  function evaluateParallel(model, hardware, tp, pp, workload) {
    const m = normalizeModel(model);
    const h = normalizeHardware(hardware);
    const w = normalizeWorkload(workload);
    const t = Math.max(1, Math.floor(numberOr(tp, 1)));
    const p = Math.max(1, Math.floor(numberOr(pp, 1)));
    const gpus = t * p;
    const totalWeightsGB = weightsBytes(m) / GB;
    const weightsPerGpuGB = totalWeightsGB / gpus;
    const usableGB = h.gpuMemGB * h.utilization;
    const freePerGpuGB = usableGB - weightsPerGpuGB - h.overheadGB;
    const totalKvGB = Math.max(0, freePerGpuGB) * gpus;
    const kv = kvPerToken(m);
    const avgTokens = w.inputTokens + w.outputTokens;
    const maxRequestsAvg = kv.bytes > 0 && avgTokens > 0
      ? (totalKvGB * GB) / (kv.bytes * avgTokens)
      : null;
    const maxRequestsMax = kv.bytes > 0
      ? (totalKvGB * GB) / (kv.bytes * m.maxContext)
      : null;
    const warnings = [];

    if (m.architecture !== 'mla' && t > m.kvHeads) {
      warnings.push('TP 大于 KV head 数，KV 可能被复制，工具会低估显存占用。');
    }
    if (t > 1 && m.heads % t !== 0) {
      warnings.push('TP 不整除 attention heads，需确认框架是否支持。');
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
      warnings.push('MoE 模型通常需要 EP/DP-attention，本工具按 TP×PP 均匀切分做容量估算，不替代 EP/EPLB 规划。');
    }
    if (m.architecture === 'mla') {
      warnings.push('MLA 的 KV 常通过 attention DP/EP 并行，这里按 TP×PP 均匀切分只是近似。');
    }
    if (freePerGpuGB < 0) {
      warnings.push('当前 TP/PP 下，权重加运行时开销已经超过单卡显存预算。');
    }

    return {
      tp: t,
      pp: p,
      gpusPerInstance: gpus,
      nodesPerInstance: gpus / h.gpusPerNode,
      weightsTotalGB: totalWeightsGB,
      weightsPerGpuGB: weightsPerGpuGB,
      usableGB: usableGB,
      freePerGpuGB: freePerGpuGB,
      totalKvGB: totalKvGB,
      fits: freePerGpuGB >= 0,
      maxRequestsAvg: maxRequestsAvg,
      maxRequestsMaxContext: maxRequestsMax,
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

  function computePD(model, hardware, workload, selected) {
    const m = normalizeModel(model);
    const h = normalizeHardware(hardware);
    const w = normalizeWorkload(workload);
    const sel = evaluateParallel(m, h, selected && selected.tp, selected && selected.pp, w);
    const kv = kvPerToken(m);
    const factor = 1 + w.headroomPct / 100;
    const canRatio = w.prefillThroughput > 0 && w.decodeThroughput > 0;
    const ratio = canRatio
      ? ratioText(w.inputTokens / w.prefillThroughput, w.outputTokens / w.decodeThroughput)
      : '—';
    const pNeeded = canRatio && w.requestRate > 0 ? w.requestRate * w.inputTokens / w.prefillThroughput : null;
    const dNeeded = canRatio && w.requestRate > 0 ? w.requestRate * w.outputTokens / w.decodeThroughput : null;
    const pProvisioned = pNeeded === null ? null : pNeeded * factor;
    const dProvisioned = dNeeded === null ? null : dNeeded * factor;
    const pGpus = pProvisioned === null ? null : pProvisioned * sel.gpusPerInstance;
    const dGpus = dProvisioned === null ? null : dProvisioned * sel.gpusPerInstance;
    const totalGpus = pGpus === null ? null : pGpus + dGpus;
    const totalNodes = totalGpus === null ? null : Math.ceil(totalGpus / h.gpusPerNode);
    const transferBytes = kv.bytes * w.inputTokens;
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
      canRatio: canRatio,
      pNeeded: pNeeded,
      dNeeded: dNeeded,
      pProvisioned: pProvisioned,
      dProvisioned: dProvisioned,
      pGpus: pGpus,
      dGpus: dGpus,
      totalGpus: totalGpus,
      totalNodes: totalNodes,
      transferBytes: transferBytes,
      transferMs: transferMs,
      prefillMs: prefillMs,
      transferRatio: transferRatio,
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
    weightsBytes: weightsBytes,
    kvPerToken: kvPerToken,
    kvSize: kvSize,
    evaluateParallel: evaluateParallel,
    enumerateParallelConfigs: enumerateParallelConfigs,
    computePD: computePD,
    parseConfigJSON: parseConfigJSON,
    ratioText: ratioText,
    formatBytes: formatBytes,
    formatGB: formatGB,
    formatCount: formatCount
  };
});
