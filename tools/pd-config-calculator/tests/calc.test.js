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
    utilization: 0.9, overheadGB: 4, maxTp: 8, maxPp: 1
  };
  const wl = { inputTokens: 2000, outputTokens: 500 };
  const llama70 = model('llama31_70b');

  const tp8 = calc.evaluateParallel(llama70, hw, 8, 1, wl);
  assert.strictEqual(tp8.fits, true);
  approx(tp8.gpusPerInstance, 8, 1e-9);
  approx(tp8.weightsPerGpuGB, 17.65, 0.001);
  assert.ok(tp8.maxRequestsAvg > 1000, 'TP=8 should have a lot of KV capacity');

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
    utilization: 0.9, overheadGB: 4, maxTp: 8, maxPp: 1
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
  approx(pd.pProvisioned, 1.2, 1e-9, 'P instances with 20% headroom');
  approx(pd.dProvisioned, 3, 1e-9, 'D instances with 20% headroom');
  approx(pd.totalGpus, 1.2 * 8 + 3 * 8, 1e-9);
  assert.strictEqual(pd.totalNodes, 5);
  approx(pd.transferMs, 13.1072, 1e-3, '2k-token KV transfer at 50 GB/s');
  assert.ok(pd.warnings.length >= 0);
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
