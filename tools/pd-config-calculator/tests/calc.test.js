/* Run with: node tests/calc.test.js */
const assert = require('assert');
const calc = require('../calc.js');

function model(name) {
  return Object.assign({}, calc.MODEL_PRESETS[name]);
}

function approx(actual, expected, eps, message) {
  assert.ok(Math.abs(actual - expected) <= eps, (message || '') + ' expected ' + expected + ', got ' + actual);
}

// --- KV cache formulas ------------------------------------------------------
{
  const llama70 = model('llama31_70b');
  const kv = calc.kvPerToken(llama70);
  assert.strictEqual(kv.bytes, 327680, 'Llama-3.1-70B KV/token');
  assert.strictEqual(kv.perLayerBytes, 4096);
  assert.strictEqual(kv.layersUsed, 80);
  approx(kv.bytes / (1024 * 1024), 0.3125, 1e-9, 'KV/token in MiB');
}

{
  const qwen = model('qwen3_32b');
  assert.strictEqual(calc.kvPerToken(qwen).bytes, 262144);
}

{
  const deepseek = model('deepseek_v3');
  const kv = calc.kvPerToken(deepseek);
  assert.strictEqual(kv.bytes, 70272, 'DeepSeek-V3 MLA KV/token');
  assert.strictEqual(kv.perLayerBytes, 1152);
  assert.strictEqual(kv.layersUsed, 61);
}

{
  const llama70 = model('llama31_70b');
  llama70.kvDtype = 'fp8';
  assert.strictEqual(calc.kvPerToken(llama70).bytes, 163840, 'FP8 halves KV');
}

{
  const llama70 = model('llama31_70b');
  llama70.kvOverrideBytes = 12345;
  assert.strictEqual(calc.kvPerToken(llama70).bytes, 12345, 'manual KV override');
}

// --- KV size / weights ------------------------------------------------------
{
  const llama70 = model('llama31_70b');
  const size = calc.kvSize(llama70, 32768, 1);
  assert.strictEqual(size.perTokenBytes, 327680);
  assert.strictEqual(size.perSequenceBytes, 10737418240);
  assert.strictEqual(size.totalBytes, 10737418240);
  assert.ok(size.formula.indexOf('80 × 2 × 8 KV heads') !== -1);
}

{
  const llama70 = model('llama31_70b');
  const weights = calc.weightsBytes(llama70);
  approx(weights / calc.GB, 70.6 * 2, 1e-6, 'weights GB');
  approx(weights / calc.GIB, 131.5, 0.1, 'weights GiB');
}

// --- Hardware feasibility ---------------------------------------------------
{
  const hw = {
    gpuMemGB: 141, gpusPerNode: 8, nodes: 10,
    utilization: 0.9, overheadGB: 4, maxTp: 8, maxPp: 1, maxNumSeqs: 0
  };
  const wl = { inputTokens: 2000, outputTokens: 500 };
  const llama70 = model('llama31_70b');

  const tp8 = calc.evaluateParallel(llama70, hw, 8, 1, wl);
  assert.strictEqual(tp8.fits, true);
  approx(tp8.gpusPerInstance, 8, 1e-9);
  approx(tp8.weightsPerGpuGB, 17.65, 0.001);
  assert.ok(tp8.maxRequestsAvg > 900, 'TP=8 should have a lot of KV capacity');

  const tp2 = calc.evaluateParallel(llama70, hw, 2, 1, wl);
  assert.strictEqual(tp2.fits, true);
  assert.ok(tp2.maxRequestsAvg < tp8.maxRequestsAvg, 'TP=2 has less KV capacity than TP=8');

  const tp1 = calc.evaluateParallel(llama70, hw, 1, 1, wl);
  assert.strictEqual(tp1.fits, false, '70B BF16 cannot fit on one 141GB GPU');
}

{
  const rows = calc.enumerateParallelConfigs(
    model('llama31_70b'),
    { gpuMemGB: 141, gpusPerNode: 8, nodes: 10, utilization: 0.9, overheadGB: 4, maxTp: 8, maxPp: 1 },
    { inputTokens: 2000, outputTokens: 500 }
  );
  assert.ok(rows.length >= 3);
  assert.ok(rows.some(function (r) { return r.tp === 8 && r.pp === 1 && r.fits; }));
  assert.ok(rows.every(function (r) { return r.gpusPerInstance === r.tp * r.pp; }));
}

// --- P:D ratio and workload calculation ------------------------------------
{
  const hw = {
    gpuMemGB: 141, gpusPerNode: 8, nodes: 10,
    utilization: 0.9, overheadGB: 4, maxTp: 8, maxPp: 1, maxNumSeqs: 0
  };
  const wl = {
    inputTokens: 2000, outputTokens: 500, requestRate: 10,
    prefillThroughput: 20000, decodeThroughput: 2000,
    headroomPct: 20, networkBandwidthGBps: 50
  };
  const pd = calc.computePD(model('llama31_70b'), hw, wl, { tp: 8, pp: 1 });
  assert.strictEqual(pd.canRatio, true);
  approx(pd.pNeeded, 1, 1e-9, 'P instances');
  approx(pd.dNeeded, 2.5, 1e-9, 'D instances');
  approx(pd.pRatioPart, 0.1, 1e-9, 'P unit demand');
  approx(pd.dRatioPart, 0.25, 1e-9, 'D unit demand');
  assert.strictEqual(pd.usingExampleThroughput, true);
  assert.ok(pd.warnings.some(function (w) { return w.indexOf('示例占位值') !== -1; }));
  approx(pd.pProvisioned, 1.2, 1e-9, 'P instances with 20% headroom');
  approx(pd.dProvisioned, 3, 1e-9, 'D instances with 20% headroom');
  approx(pd.pInstances, 2, 1e-9);
  approx(pd.dInstances, 3, 1e-9);
  assert.strictEqual(pd.pInstancesRatio, '40.0% : 60.0%');
  approx(pd.totalGpus, 2 * 8 + 3 * 8, 1e-9);
  assert.strictEqual(pd.pNodes, 2);
  assert.strictEqual(pd.dNodes, 3);
  assert.strictEqual(pd.totalNodes, 5);
  assert.strictEqual(pd.pNodesRatio, '40.0% : 60.0%');
  approx(pd.transferMs, 13.1072, 1e-3, '2k-token KV transfer at 50 GB/s');
  assert.ok(pd.warnings.length >= 0);
}

{
  const hw = {
    gpuMemGB: 141, gpusPerNode: 8, nodes: 10,
    utilization: 0.9, overheadGB: 4, maxTp: 8, maxPp: 1, maxNumSeqs: 0
  };
  const pd = calc.computePD(model('llama31_70b'), hw, {
    inputTokens: 2000, outputTokens: 500, requestRate: 10,
    prefillThroughput: 2000 / ((7 / 3) * (500 / 2000)), decodeThroughput: 2000,
    headroomPct: 20, networkBandwidthGBps: 50
  }, { tp: 8, pp: 1 });
  assert.ok(pd.ratio.indexOf('70.0% : 30.0%') === 0, 'I/O=4 and C_P/C_D≈1.71 should give 7:3');
}

{
  const pd = calc.computePD(
    model('llama31_70b'),
    { gpuMemGB: 141, gpusPerNode: 8, nodes: 10, utilization: 0.9, overheadGB: 4 },
    { inputTokens: 2000, outputTokens: 500, prefillThroughput: 0, decodeThroughput: 0 },
    { tp: 8, pp: 1 }
  );
  assert.strictEqual(pd.canRatio, false);
  assert.strictEqual(pd.ratio, '—');
  assert.ok(pd.warnings.some(function (w) { return w.indexOf('实测吞吐') !== -1; }));
}

// --- KV replication / concurrency caps --------------------------------------
{
  const llama70 = model('llama31_70b');
  assert.strictEqual(calc.autoKvReplication(llama70, 8), 1);
  assert.strictEqual(calc.autoKvReplication(llama70, 16), 2);
  assert.strictEqual(calc.autoKvReplication(model('deepseek_v3'), 8), 8);

  const hw = {
    gpuMemGB: 141, gpusPerNode: 16, nodes: 1, utilization: 0.9,
    overheadGB: 4, maxTp: 16, maxPp: 1, maxNumSeqs: 0
  };
  const tp16 = calc.evaluateParallel(llama70, hw, 16, 1, { inputTokens: 2000, outputTokens: 500 });
  assert.strictEqual(tp16.kvReplicationFactor, 2);

  const hwCap = {
    gpuMemGB: 141, gpusPerNode: 8, nodes: 10, utilization: 0.9,
    overheadGB: 4, maxTp: 8, maxPp: 1, maxNumSeqs: 256
  };
  const capped = calc.evaluateParallel(llama70, hwCap, 8, 1, { inputTokens: 2000, outputTokens: 500 });
  assert.strictEqual(capped.maxRequestsAvg, 256);
  assert.ok(capped.maxRequestsAvgRaw > 256);
  assert.strictEqual(capped.concurrencyCapped, true);

  const manual = calc.evaluateParallel(llama70, {
    gpuMemGB: 141, gpusPerNode: 8, nodes: 10, utilization: 0.9,
    overheadGB: 4, weightShardFactor: 16, kvReplicationFactor: 1, maxNumSeqs: 0
  }, 8, 1, { inputTokens: 2000, outputTokens: 500 });
  assert.strictEqual(manual.weightShardFactor, 16);
  assert.strictEqual(manual.kvReplicationFactor, 1);
}

// --- Little's Law ------------------------------------------------------------
{
  const hw = {
    gpuMemGB: 141, gpusPerNode: 8, nodes: 10, utilization: 0.9,
    overheadGB: 4, maxTp: 8, maxPp: 1, maxNumSeqs: 0
  };
  const wl = {
    inputTokens: 2000, outputTokens: 500, requestRate: 10,
    prefillThroughput: 20000, decodeThroughput: 2000, headroomPct: 20,
    networkBandwidthGBps: 50, ttftMs: 600, tpotMs: 12, kvOverheadPct: 10
  };
  const pd = calc.computePD(model('llama31_70b'), hw, wl, { tp: 8, pp: 1 });
  const little = calc.computeLittle(model('llama31_70b'), hw, wl, pd, { tp: 8, pp: 1 });
  approx(little.averageLatencySec, 6.6, 1e-9);
  approx(little.inflightRequests, 66, 1e-9);
  approx(little.prefillInflight, 6, 1e-9);
  approx(little.decodeInflight, 60, 1e-9);
  approx(little.decodeKvGB, 54.0672, 1e-3);
  assert.strictEqual(little.kvBoundDInstances, 1);
  assert.strictEqual(little.concurrencyBoundDInstances, 1);
  approx(little.pUtilization, 0.5, 1e-9);
  approx(little.dUtilization, 5000 / 6000, 1e-9);
}

// --- Network / NIC / NUMA ----------------------------------------------------
{
  const hw = {
    gpuMemGB: 141, gpusPerNode: 8, nodes: 10, utilization: 0.9,
    overheadGB: 4, maxTp: 8, maxPp: 1, maxNumSeqs: 0
  };
  const wl = {
    inputTokens: 2000, outputTokens: 500, requestRate: 10,
    prefillThroughput: 20000, decodeThroughput: 2000, headroomPct: 20,
    networkBandwidthGBps: 50, kvOverheadPct: 10
  };
  const pd = calc.computePD(model('llama31_70b'), hw, wl, { tp: 8, pp: 1 });
  const shared = calc.computeNetwork(model('llama31_70b'), hw, wl, {
    nicSpeedGbps: 400, nicEfficiencyPct: 85, nicsPerNode: 8, storeNicsPerNode: 0,
    storeTrafficGBpsPerNode: 100, numaDomains: 2, gpusPerNuma: 4,
    nicsPerNuma: 4, numaPenaltyPct: 10, nvlDomainGpus: 8
  }, { tp: 8, pp: 1 }, pd);
  approx(shared.nicGBps, 42.5, 1e-9);
  approx(shared.totalNodeBandwidthGBps, 340, 1e-9);
  assert.strictEqual(shared.sharedNic, true);
  approx(shared.pdEffectiveNodeBandwidthGBps, 240, 1e-9);
  approx(shared.instanceBandwidthAfterNumaGBps, 216, 1e-9);
  approx(shared.kvTransferMs, 3.337, 1e-2);
  approx(shared.pdTrafficGBps, 7.20896, 1e-5);
  approx(shared.pdTrafficPerPNodeGBps, 3.60448, 1e-5);
  assert.ok(shared.warnings.some(function (w) { return w.indexOf('共用 NIC') !== -1; }));

  const dedicated = calc.computeNetwork(model('llama31_70b'), hw, wl, {
    nicSpeedGbps: 400, nicEfficiencyPct: 85, nicsPerNode: 8, storeNicsPerNode: 4,
    storeTrafficGBpsPerNode: 100, numaDomains: 2, gpusPerNuma: 4,
    nicsPerNuma: 4, numaPenaltyPct: 10, nvlDomainGpus: 8
  }, { tp: 8, pp: 1 }, pd);
  assert.strictEqual(dedicated.sharedNic, false);
  approx(dedicated.pdDedicatedNics, 4, 1e-9);
  approx(dedicated.pdDedicatedBandwidthGBps, 170, 1e-9);
  approx(dedicated.storeDedicatedBandwidthGBps, 170, 1e-9);
  approx(dedicated.instanceBandwidthAfterNumaGBps, 153, 1e-9);
  assert.ok(dedicated.warnings.every(function (w) { return w.indexOf('共用 NIC') === -1; }));

  const oversubscribed = calc.computeNetwork(model('llama31_70b'), hw, wl, {
    nicSpeedGbps: 400, nicEfficiencyPct: 85, nicsPerNode: 8, storeNicsPerNode: 4,
    storeTrafficGBpsPerNode: 100, numaDomains: 2, gpusPerNuma: 4,
    nicsPerNuma: 4, numaPenaltyPct: 10, nvlDomainGpus: 8, oversubscription: 2
  }, { tp: 8, pp: 1 }, pd);
  approx(oversubscribed.instanceBandwidthAfterNumaGBps, 76.5, 1e-9);
}

// --- Store placement / fault radius -----------------------------------------
{
  const placement = calc.computePlacement({
    storeNodes: 64, blocksPerRequest: 256, localCapacityBlocks: 64, failedNodes: 1
  });
  assert.strictEqual(placement.localDistinct, 4);
  approx(placement.localAffected, 4 / 64, 1e-9);
  approx(placement.randomRemoteFraction, 63 / 64, 1e-9);
  approx(placement.localRemoteFraction, 0.75, 1e-9);
  assert.ok(placement.randomAffected > 0.98);
  assert.ok(placement.randomDistinct > 62);
}

// --- new 2026 model presets -------------------------------------------------
{
  assert.strictEqual(calc.DTYPE_BYTES.fp4, 0.53125);
  const kimiK3 = model('kimi_k3');
  assert.strictEqual(calc.kvPerToken(kimiK3).bytes, 27648);
  assert.strictEqual(calc.kvFixedBytesPerSequence(kimiK3), 449372160);
  const kimi = model('kimi_k31_pro');
  assert.strictEqual(calc.kvPerToken(kimi).bytes, 18912);
  assert.strictEqual(calc.kvFixedBytesPerSequence(kimi), 449372160);
  const kimiSize = calc.kvSize(kimi, 32768, 1);
  assert.strictEqual(kimiSize.fixedBytesPerSequence, 449372160);
  assert.strictEqual(kimiSize.perSequenceBytes, 18912 * 32768 + 449372160);
  approx(calc.weightsBytes(kimi) / 1e9, 2800 * 0.53125, 1e-6);

  const glm53 = model('glm53');
  assert.strictEqual(calc.kvPerToken(glm53).bytes, 95232);
  assert.strictEqual(calc.kvFixedBytesPerSequence(glm53), 0);

  const glm54 = model('glm54');
  assert.strictEqual(calc.kvPerToken(glm54).bytes, 95232);
  assert.strictEqual(calc.kvFixedBytesPerSequence(glm54), 28 * 128 * 576 * 2);
  const glm54Size = calc.kvSize(glm54, 32768, 1);
  assert.strictEqual(glm54Size.perSequenceBytes, 95232 * 32768 + 28 * 128 * 576 * 2);

  const ds41 = model('deepseek_v41_flash');
  assert.strictEqual(calc.kvPerToken(ds41).bytes, 890);
  assert.strictEqual(calc.kvPerToken(ds41).override, true);
  assert.strictEqual(calc.kvFixedBytesPerSequence(ds41), 0);

  const hw = {
    gpuMemGB: 192, gpusPerNode: 16, nodes: 20, utilization: 0.9,
    overheadGB: 4, maxNumSeqs: 0
  };
  const wl = { inputTokens: 2000, outputTokens: 500, requestRate: 1, kvOverheadPct: 10 };
  const kimiEval = calc.evaluateParallel(kimi, hw, 8, 1, wl);
  assert.strictEqual(kimiEval.fixedKvReplicationFactor, 1);
  assert.strictEqual(kimiEval.kvFixedBytesPerSequence, 449372160);
  assert.ok(kimiEval.kvPerRequestTokenBytes > 0);
  const glm54Eval = calc.evaluateParallel(glm54, hw, 8, 1, wl);
  assert.strictEqual(glm54Eval.fixedKvReplicationFactor, 8);
  assert.strictEqual(glm54Eval.kvFixedBytesPerSequence, 28 * 128 * 576 * 2);
}

// --- config.json parser -----------------------------------------------------
{
  const qwen = calc.parseConfigJSON(JSON.stringify({
    model_type: 'qwen3',
    hidden_size: 5120,
    num_hidden_layers: 64,
    num_attention_heads: 64,
    num_key_value_heads: 8,
    head_dim: 128,
    max_position_embeddings: 40960,
    torch_dtype: 'bfloat16'
  }));
  assert.strictEqual(qwen.patch.architecture, 'gqa');
  assert.strictEqual(qwen.patch.layers, 64);
  assert.strictEqual(qwen.patch.kvHeads, 8);
  assert.strictEqual(qwen.patch.headDim, 128);
  assert.strictEqual(qwen.patch.weightsDtype, 'bf16');
  assert.strictEqual(qwen.patch.kvLoraRank, undefined);
  assert.ok(qwen.warnings.some(function (w) { return w.indexOf('参数量') !== -1; }));
}

{
  const ds = calc.parseConfigJSON(JSON.stringify({
    model_type: 'deepseek_v3',
    num_hidden_layers: 61,
    num_attention_heads: 128,
    num_key_value_heads: 128,
    kv_lora_rank: 512,
    qk_rope_head_dim: 64,
    max_position_embeddings: 163840,
    num_experts: 256,
    torch_dtype: 'bfloat16'
  }));
  assert.strictEqual(ds.patch.architecture, 'mla');
  assert.strictEqual(ds.patch.layers, 61);
  assert.strictEqual(ds.patch.kvLoraRank, 512);
  assert.strictEqual(ds.patch.qkRopeDim, 64);
  assert.strictEqual(ds.patch.maxContext, 163840);
  assert.strictEqual(ds.patch.moe, true);
}

{
  const nested = calc.parseConfigJSON(JSON.stringify({
    model_type: 'multimodal',
    text_config: {
      num_hidden_layers: 32,
      num_attention_heads: 32,
      num_key_value_heads: 8,
      head_dim: 128,
      max_position_embeddings: 131072
    }
  }));
  assert.strictEqual(nested.patch.layers, 32);
  assert.strictEqual(nested.patch.maxContext, 131072);
}

{
  assert.throws(function () { calc.parseConfigJSON('{not-json'); }, /JSON/);
}

console.log('All PD calculator tests passed.');
