(function () {
  'use strict';

  const P = window.PDCalc;
  const $ = function (id) { return document.getElementById(id); };
  const get = function (id) { return $(id).value; };
  const num = function (id, fallback) {
    const n = parseFloat($(id).value);
    return Number.isFinite(n) ? n : fallback;
  };

  let lastNetwork = null;

  function esc(value) {
    return String(value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function setValue(id, value) {
    const el = $(id);
    if (!el) return;
    el.value = value === null || value === undefined ? '' : value;
  }

  function syncArchFields() {
    const mla = get('architecture') === 'mla';
    document.querySelectorAll('.arch-gqa').forEach(function (el) { el.hidden = mla; });
    document.querySelectorAll('.arch-mla').forEach(function (el) { el.hidden = !mla; });
  }

  function readModel() {
    const layers = Math.max(1, Math.floor(num('layers', 1)));
    return {
      name: get('modelName') || 'Custom model',
      architecture: get('architecture'),
      paramsB: Math.max(0, num('paramsB', 0)),
      layers: layers,
      heads: Math.max(1, Math.floor(num('heads', 1))),
      kvHeads: Math.max(1, Math.floor(num('kvHeads', 1))),
      headDim: Math.max(1, num('headDim', 128)),
      kvLoraRank: Math.max(0, Math.floor(num('kvLoraRank', 0))),
      qkRopeDim: Math.max(0, Math.floor(num('qkRopeDim', 0))),
      fullLayers: Math.max(0, Math.floor(num('fullLayers', layers))),
      maxContext: Math.max(1, Math.floor(num('maxContext', 4096))),
      weightsDtype: get('weightsDtype'),
      kvDtype: get('kvDtype'),
      moe: $('isMoe').checked,
      extraKvBytes: Math.max(0, num('extraKvBytes', 0)),
      kvOverrideBytes: Math.max(0, num('kvOverrideBytes', 0)),
      kvFixedBytes: Math.max(0, num('kvFixedBytes', 0)),
      kvFixedReplicationFactor: Math.max(0, num('kvFixedReplicationFactor', 0)),
      kvWindowLayers: Math.max(0, Math.floor(num('kvWindowLayers', 0))),
      kvWindowTokens: Math.max(0, Math.floor(num('kvWindowTokens', 0))),
      kvTokensPerSequence: Math.max(1, Math.floor(num('kvTokens', 32768))),
      kvSequences: Math.max(1, Math.floor(num('kvSequences', 1)))
    };
  }

  function readHardware() {
    return {
      gpuMemGB: Math.max(1, num('gpuMemGB', 80)),
      gpusPerNode: Math.max(1, Math.floor(num('gpusPerNode', 8))),
      nodes: Math.max(1, Math.floor(num('nodes', 1))),
      utilization: Math.min(1, Math.max(0.1, num('utilizationPct', 90) / 100)),
      overheadGB: Math.max(0, num('overheadGB', 4)),
      maxTp: Math.max(1, Math.floor(num('maxTp', 8))),
      maxPp: Math.max(1, Math.floor(num('maxPp', 2))),
      maxNumSeqs: Math.max(0, Math.floor(num('maxNumSeqs', 256))),
      weightShardFactor: Math.max(0, num('weightShardFactor', 0)),
      kvReplicationFactor: Math.max(0, num('kvReplicationFactor', 0))
    };
  }

  function readWorkload() {
    return {
      inputTokens: Math.max(1, num('inputTokens', 2000)),
      outputTokens: Math.max(1, num('outputTokens', 500)),
      requestRate: Math.max(0, num('requestRate', 0)),
      prefillThroughput: Math.max(0, num('prefillThroughput', 0)),
      decodeThroughput: Math.max(0, num('decodeThroughput', 0)),
      headroomPct: Math.max(0, num('headroomPct', 20)),
      networkBandwidthGBps: Math.max(0, num('networkBandwidthGBps', 50)),
      ttftMs: Math.max(0, num('ttftMs', 600)),
      tpotMs: Math.max(0.1, num('tpotMs', 12)),
      kvOverheadPct: Math.max(0, num('kvOverheadPct', 10))
    };
  }

  function readNetwork() {
    return {
      nicSpeedGbps: Math.max(1, num('nicSpeedGbps', 400)),
      nicEfficiencyPct: Math.min(100, Math.max(1, num('nicEfficiencyPct', 85))),
      nicsPerNode: Math.max(1, Math.floor(num('nicsPerNode', 8))),
      storeNicsPerNode: Math.max(0, Math.floor(num('storeNicsPerNode', 0))),
      storeTrafficGBpsPerNode: Math.max(0, num('storeTrafficGBpsPerNode', 0)),
      oversubscription: Math.max(1, num('oversubscription', 1)),
      numaDomains: Math.max(1, Math.floor(num('numaDomains', 2))),
      gpusPerNuma: Math.max(1, Math.floor(num('gpusPerNuma', 4))),
      nicsPerNuma: Math.max(0, Math.floor(num('nicsPerNuma', 4))),
      numaPenaltyPct: Math.max(0, Math.min(90, num('numaPenaltyPct', 10))),
      nvlDomainGpus: Math.max(1, Math.floor(num('nvlDomainGpus', 8)))
    };
  }

  function readPlacement() {
    return {
      storeNodes: Math.max(1, Math.floor(num('storeNodes', 64))),
      blocksPerRequest: Math.max(1, Math.floor(num('blocksPerRequest', 256))),
      localCapacityBlocks: Math.max(1, Math.floor(num('localCapacityBlocks', 64))),
      failedNodes: Math.max(0, Math.floor(num('failedNodes', 1)))
    };
  }

  function formatNum(value, digits) {
    if (value === null || value === undefined || !Number.isFinite(value)) return '—';
    return value.toFixed(digits === undefined ? 2 : digits).replace(/\.0+$/, '');
  }

  function formatPct(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return '—';
    return (value * 100).toFixed(1) + '%';
  }

  function formatGBps(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return '—';
    return value.toFixed(1) + ' GB/s';
  }

  function warningsHtml(warnings, emptyText) {
    const unique = [];
    warnings.forEach(function (w) {
      if (w && unique.indexOf(w) === -1) unique.push(w);
    });
    if (!unique.length) {
      return '<div class="empty good">' + esc(emptyText || '暂无显著告警。') + '</div>';
    }
    return '<ul class="warning-list">' + unique.map(function (w) {
      return '<li>' + esc(w) + '</li>';
    }).join('') + '</ul>';
  }

  function renderKV(kv, model, workload) {
    const averageTokens = workload.inputTokens + workload.outputTokens;
    const perRequest = kv.perTokenBytes * averageTokens + kv.fixedBytesPerSequence;
    const maxContextRequest = kv.perTokenBytes * model.maxContext + kv.fixedBytesPerSequence;
    const overheadFactor = 1 + workload.kvOverheadPct / 100;
    const plannedTotal = kv.totalBytes * overheadFactor;
    $('kvResult').innerHTML =
      '<div class="metric-grid ' + (kv.fixedBytesPerSequence > 0 ? 'four' : 'kv-grid') + '">' +
        '<div class="metric"><span class="metric-label">KV / token</span><strong>' + esc(P.formatBytes(kv.perTokenBytes)) + '</strong></div>' +
        (kv.fixedBytesPerSequence > 0
          ? '<div class="metric"><span class="metric-label">固定状态/窗口 / 序列</span><strong>' + esc(P.formatBytes(kv.fixedBytesPerSequence)) + '</strong></div>'
          : '') +
        '<div class="metric"><span class="metric-label">KV / 序列（' + esc(kv.tokensPerSequence.toLocaleString('en-US')) + ' tokens）</span><strong>' + esc(P.formatBytes(kv.perSequenceBytes)) + '</strong></div>' +
        '<div class="metric"><span class="metric-label">总逻辑 KV（' + esc(kv.sequences.toLocaleString('en-US')) + ' 条序列）</span><strong>' + esc(P.formatBytes(kv.totalBytes)) + '</strong></div>' +
        '<div class="metric"><span class="metric-label">含分页开销（+' + esc(workload.kvOverheadPct) + '%）</span><strong>' + esc(P.formatBytes(plannedTotal)) + '</strong></div>' +
        '<div class="metric"><span class="metric-label">平均单请求 KV（输入+输出）</span><strong>' + esc(P.formatBytes(perRequest)) + '</strong></div>' +
        '<div class="metric"><span class="metric-label">Max context 单请求 KV</span><strong>' + esc(P.formatBytes(maxContextRequest)) + '</strong></div>' +
      '</div>' +
      '<p class="formula"><span class="formula-label">公式</span><code>' + esc(kv.formula) + '</code></p>' +
      '<p class="hint">逻辑 payload，不含权重、allocator/page padding、临时运行时 buffer；含开销列按上方“KV 分页/碎片开销”放大。' +
      (model.architecture === 'mla' ? ' MLA 使用压缩的 KV latent（kv_lora_rank + qk_rope_head_dim），不要套 GQA 的 2 × KV heads 公式。' : '') +
      (kv.fixedBytesPerSequence > 0 ? ' 模型还有固定每序列状态/滑窗，已计入 KV/序列、总 KV 与平均请求，但不能按 token 线性外推。' : '') +
      '</p>';
  }

  function renderCandidates(rows, selected, ready) {
    const tbody = $('candidateRows');
    if (!ready) {
      tbody.innerHTML = '<tr><td colspan="9" class="empty">请先填写总参数量（B），才能判断权重显存和并发上限。</td></tr>';
      return;
    }
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="9" class="empty">没有候选配置，请调整最大 TP/PP。</td></tr>';
      return;
    }
    tbody.innerHTML = rows.map(function (row) {
      const isSelected = row.tp === selected.tp && row.pp === selected.pp;
      const fitText = row.fits ? '可放下' : '放不下';
      const fitClass = row.fits ? 'badge-fit' : 'badge-bad';
      const notes = row.warnings.length ? row.warnings[0] : '';
      return '<tr class="candidate-row' + (isSelected ? ' selected' : '') + '" data-tp="' + row.tp + '" data-pp="' + row.pp + '" tabindex="0" title="点击采用 TP=' + row.tp + ', PP=' + row.pp + '">' +
        '<td><strong>' + row.tp + '</strong></td>' +
        '<td>' + row.pp + '</td>' +
        '<td>' + row.gpusPerInstance + '</td>' +
        '<td>' + row.weightsPerGpuGB.toFixed(2) + ' GB</td>' +
        '<td><span class="badge ' + fitClass + '">' + fitText + '</span></td>' +
        '<td>' + esc(P.formatCount(row.maxRequestsAvgRaw)) + '</td>' +
        '<td>' + esc(P.formatCount(row.maxRequestsAvg)) + '</td>' +
        '<td>' + esc(P.formatCount(row.maxRequestsMaxContext)) + '</td>' +
        '<td class="note">' + esc(notes) + '</td>' +
      '</tr>';
    }).join('');
  }

  function renderSelected(selected, ready) {
    if (!ready) {
      $('selectedResult').innerHTML = '<div class="empty">缺少模型参数量，无法判断显存和 KV 并发容量。</div>';
      return;
    }
    const fitLabel = selected.fits ? '权重与运行时开销可放下' : '显存放不下';
    const fitClass = selected.fits ? 'badge-fit' : 'badge-bad';
    const seqCap = selected.maxNumSeqs > 0 ? selected.maxNumSeqs : '不限';
    $('selectedResult').innerHTML =
      '<div class="selected-head"><strong>TP=' + selected.tp + ' × PP=' + selected.pp + '</strong>' +
        '<span class="badge ' + fitClass + '">' + fitLabel + '</span></div>' +
      '<div class="inline-badges">' +
        '<span class="badge badge-neutral">权重切分因子 ' + esc(selected.weightShardFactor) + '</span>' +
        '<span class="badge badge-neutral">每请求 KV 复制因子 ' + esc(selected.kvReplicationFactor.toFixed(2)) + '</span>' +
        '<span class="badge badge-neutral">max_num_seqs ' + esc(seqCap) + '</span>' +
        '<span class="badge badge-neutral">KV 分页开销 ' + esc(selected.kvOverheadPct) + '%</span>' +
        (selected.kvFixedBytesPerSequence > 0
          ? '<span class="badge badge-neutral">固定状态/窗口 ' + esc(P.formatBytes(selected.kvFixedBytesPerSequence)) + ' / 序列（复制 ×' + esc(selected.fixedKvReplicationFactor.toFixed(2)) + '）</span>'
          : '') +
      '</div>' +
      '<div class="metric-grid four">' +
        '<div class="metric"><span class="metric-label">实例 GPU</span><strong>' + selected.gpusPerInstance + '</strong></div>' +
        '<div class="metric"><span class="metric-label">权重 / GPU</span><strong>' + selected.weightsPerGpuGB.toFixed(2) + ' GB</strong></div>' +
        '<div class="metric"><span class="metric-label">单卡可用显存</span><strong>' + selected.usableGB.toFixed(1) + ' GB</strong></div>' +
        '<div class="metric"><span class="metric-label">KV 容量 / 实例</span><strong>' + selected.totalKvGB.toFixed(1) + ' GB</strong></div>' +
        '<div class="metric"><span class="metric-label">KV 容量上限（平均长度）</span><strong>' + esc(P.formatCount(selected.maxRequestsAvgRaw)) + '</strong></div>' +
        '<div class="metric"><span class="metric-label">有效并发（平均长度）</span><strong>' + esc(P.formatCount(selected.maxRequestsAvg)) + '</strong></div>' +
        '<div class="metric"><span class="metric-label">KV 容量上限（max ctx）</span><strong>' + esc(P.formatCount(selected.maxRequestsMaxContextRaw)) + '</strong></div>' +
        '<div class="metric"><span class="metric-label">有效并发（max ctx）</span><strong>' + esc(P.formatCount(selected.maxRequestsMaxContext)) + '</strong></div>' +
      '</div>' +
      '<p class="hint">“可放下”只检查权重 + 运行时/激活预留；有效并发是 KV 容量上限与 max_num_seqs 的较小值。真实性能还取决于 batch、prefix 命中率、通信和 SLO。</p>';
  }

  function renderPD(pd, model, ready) {
    const p = pd;
    const ratio = p.canRatio ? p.ratio : '—';
    let allocation = '';
    if (p.pNeeded === null) {
      allocation = '<div class="empty">填写“平均请求速率 R”后，这里给出 P/D 实例数、GPU 和节点估算。</div>';
    } else {
      allocation =
        '<div class="metric-grid four">' +
          '<div class="metric"><span class="metric-label">P 需求（不含冗余）</span><strong>' + formatNum(p.pNeeded) + '</strong></div>' +
          '<div class="metric"><span class="metric-label">D 需求（不含冗余）</span><strong>' + formatNum(p.dNeeded) + '</strong></div>' +
          '<div class="metric"><span class="metric-label">P 实例（含冗余，取整）</span><strong>' + p.pInstances + '</strong></div>' +
          '<div class="metric"><span class="metric-label">D 实例（含冗余，取整）</span><strong>' + p.dInstances + '</strong></div>' +
          '<div class="metric"><span class="metric-label">P 节点</span><strong>' + (p.pNodes === null ? '—' : p.pNodes) + '</strong></div>' +
          '<div class="metric"><span class="metric-label">D 节点</span><strong>' + (p.dNodes === null ? '—' : p.dNodes) + '</strong></div>' +
          '<div class="metric"><span class="metric-label">GPU 总数</span><strong>' + formatNum(p.totalGpus, 1) + '</strong></div>' +
          '<div class="metric"><span class="metric-label">节点总数</span><strong>' + (p.totalNodes === null ? '—' : p.totalNodes) + '</strong></div>' +
        '</div>';
    }

    const transfer = p.transferMs === null ? '—' : p.transferMs.toFixed(1) + ' ms';
    const prefill = p.prefillMs === null ? '—' : p.prefillMs.toFixed(1) + ' ms';
    const transferRatio = p.transferRatio === null ? '—' : (p.transferRatio * 100).toFixed(1) + '%';
    const instanceRatio = p.pInstances === null || p.dInstances === null
      ? '—'
      : 'P ' + p.pInstances + ' : D ' + p.dInstances + '（' + p.pInstancesRatio + '）';
    const nodeRatio = p.pNodes === null || p.dNodes === null
      ? '—'
      : 'P ' + p.pNodes + ' : D ' + p.dNodes + '（' + p.pNodesRatio + '）';

    $('pdResult').innerHTML =
      '<div class="ratio-line"><span class="metric-label">P : D 连续需求（未含冗余/取整）</span><strong>' + esc(ratio) + '</strong>' +
        (p.usingExampleThroughput ? ' <span class="badge badge-bad">示例吞吐</span>' : '') + '</div>' +
      '<p class="hint">计算链路：<code>I / C_P</code> = ' + esc(formatNum(p.pRatioPart, 3)) +
        '，<code>O / C_D</code> = ' + esc(formatNum(p.dRatioPart, 3)) +
        ' → 连续 P:D = ' + esc(ratio) + '。含冗余并逐角色取整后：' + esc(instanceRatio) +
        '；节点比：' + esc(nodeRatio) + '。</p>' +
      '<p class="hint">C_P 是 P 实例的 input tokens/s，C_D 是 D 实例的 output tokens/s；两者必须来自同一种 TP/PP 配置、目标并发和 SLO 下的实测。' +
      (ready ? '' : ' 当前缺少模型参数量，P:D 配比仍可算，但显存结论不可信。') + '</p>' +
      allocation +
      '<p class="pd-kv"><span class="metric-label">平均 prompt 的 KV transfer</span> ' +
        '<strong>' + esc(P.formatBytes(p.transferBytes)) + '</strong> · 约 <strong>' + esc(transfer) + '</strong>' +
        '（有效带宽 ' + esc(num('networkBandwidthGBps', 0)) + ' GB/s）</p>' +
      '<div class="metric-grid compact">' +
        '<div class="metric"><span class="metric-label">估算 prefill 时间（单实例）</span><strong>' + esc(prefill) + '</strong></div>' +
        '<div class="metric"><span class="metric-label">KV transfer / prefill</span><strong>' + esc(transferRatio) + '</strong></div>' +
      '</div>' +
      '<p class="hint">余量按需求 × (1 + 额外余量%) 计算；实例数和节点数向上取整。P/D 节点按角色分别计算、未假设混部；若混部可减少节点但会增加故障域耦合。' +
      '连续 P:D 需求、取整后实例数和节点数不是同一个量，取整/冗余会放大差异。' +
      '这里假设 P/D 使用同一实例并行配置（例如 MooncakeConnector 当前常见约束）；若 P/D 异构（大模型常见），需要分别计算 P/D 并行配置并使用各自实测吞吐，当前拓扑图也不能代表异构布局。</p>';
  }

  function renderLittle(little, ready) {
    if (!ready) {
      $('littleResult').innerHTML = '<div class="empty">请先补全模型参数量，再计算 Little\'s Law 的 KV 容量闭环。</div>';
      $('littleWarnings').innerHTML = '';
      return;
    }
    const utilText = (little.pUtilization === null ? '—' : formatPct(little.pUtilization)) + ' / ' +
      (little.dUtilization === null ? '—' : formatPct(little.dUtilization));
    $('littleResult').innerHTML =
      '<div class="metric-grid four">' +
        '<div class="metric"><span class="metric-label">平均端到端延迟 W</span><strong>' + little.averageLatencySec.toFixed(2) + ' s</strong></div>' +
        '<div class="metric"><span class="metric-label">在途请求 L = R × W</span><strong>' + formatNum(little.inflightRequests, 1) + '</strong></div>' +
        '<div class="metric"><span class="metric-label">Prefill 在途请求</span><strong>' + formatNum(little.prefillInflight, 1) + '</strong></div>' +
        '<div class="metric"><span class="metric-label">Decode 在途序列</span><strong>' + formatNum(little.decodeInflight, 1) + '</strong></div>' +
        '<div class="metric"><span class="metric-label">解码 KV 需求（完整上下文）</span><strong>' + little.decodeKvGB.toFixed(1) + ' GB</strong></div>' +
        '<div class="metric"><span class="metric-label">KV-bound D 实例数</span><strong>' + (little.kvBoundDInstances === null ? '—' : little.kvBoundDInstances) + '</strong></div>' +
        '<div class="metric"><span class="metric-label">并发-bound D 实例数</span><strong>' + (little.concurrencyBoundDInstances === null ? '—' : little.concurrencyBoundDInstances) + '</strong></div>' +
        '<div class="metric"><span class="metric-label">P / D 池利用率</span><strong>' + esc(utilText) + '</strong></div>' +
      '</div>' +
      '<p class="hint">KV 需求按完整上下文 <code>I + O</code> 保守估算；W 是无排队理想值。P/D 利用率按上方已取整的含冗余实例数计算；如果 queueing 或长尾明显，实际 L 会更高。</p>';
    $('littleWarnings').innerHTML = warningsHtml(little.warnings, 'Little\'s Law 视角暂无显著告警。');
  }

  function topologySvg(net, selected, pd) {
    const pNodes = pd && pd.pNodes ? pd.pNodes : 1;
    const dNodes = pd && pd.dNodes ? pd.dNodes : 1;
    const pInstances = pd && pd.pInstances !== null && pd.pInstances !== undefined ? pd.pInstances : '—';
    const dInstances = pd && pd.dInstances !== null && pd.dInstances !== undefined ? pd.dInstances : '—';
    const sharedText = net.sharedNic ? 'PD + Store share NICs' : 'PD / Store NICs isolated';
    const storeNics = net.storeNicsPerNode;
    const storeLine = net.sharedNic
      ? 'No dedicated Store NIC'
      : 'Store NIC x' + storeNics + ' · ' + net.storeDedicatedBandwidthGBps.toFixed(1) + ' GB/s';
    const storeTrafficLine = 'Store traffic ' + net.storeTrafficGBpsPerNode.toFixed(1) + ' GB/s';
    return '<svg class="topology-svg" viewBox="0 0 1000 300" role="img" aria-label="Prefill 与 Decode 节点经 RDMA fabric 连接，Mooncake Store 使用单独或共享 NIC">' +
      '<defs><marker id="topoArrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#8f8270"></path></marker></defs>' +
      '<rect class="topo-node topo-node-pd" x="25" y="25" width="260" height="160" rx="16"></rect>' +
      '<text class="topo-title" x="45" y="52">Prefill: ' + pInstances + ' inst / ' + pNodes + ' nodes</text>' +
      '<text class="topo-text" x="45" y="78">GPU ×' + selected.gpusPerInstance + ' · TP' + selected.tp + ' × PP' + selected.pp + '</text>' +
      '<text class="topo-text" x="45" y="101">PD NIC ×' + net.pdDedicatedNics + ' · Store NIC ×' + storeNics + '</text>' +
      '<text class="topo-text" x="45" y="124">NUMA ' + net.numaDomains + ' × ' + net.gpusPerNuma + ' GPU · ' + net.nicsPerNuma + ' NIC/domain</text>' +
      '<text class="topo-text" x="45" y="147">' + (net.numaSpans ? 'NUMA penalty applied' : 'Single NUMA domain') + '</text>' +
      '<text class="topo-small" x="45" y="170">' + sharedText + '</text>' +
      '<rect class="topo-node topo-node-pd" x="715" y="25" width="260" height="160" rx="16"></rect>' +
      '<text class="topo-title" x="735" y="52">Decode: ' + dInstances + ' inst / ' + dNodes + ' nodes</text>' +
      '<text class="topo-text" x="735" y="78">GPU ×' + selected.gpusPerInstance + ' · TP' + selected.tp + ' × PP' + selected.pp + '</text>' +
      '<text class="topo-text" x="735" y="101">PD NIC ×' + net.pdDedicatedNics + ' · Store NIC ×' + storeNics + '</text>' +
      '<text class="topo-text" x="735" y="124">NUMA ' + net.numaDomains + ' × ' + net.gpusPerNuma + ' GPU · ' + net.nicsPerNuma + ' NIC/domain</text>' +
      '<text class="topo-text" x="735" y="147">' + (net.nvlSpan ? 'TP crosses NVLink domain' : 'TP inside NVLink domain') + '</text>' +
      '<text class="topo-small" x="735" y="170">KV transfer ≈ ' + (net.kvTransferMs === null ? '—' : net.kvTransferMs.toFixed(1) + ' ms') + '</text>' +
      '<rect class="topo-fabric" x="350" y="55" width="300" height="95" rx="30"></rect>' +
      '<text class="topo-title" text-anchor="middle" x="500" y="82">RDMA fabric</text>' +
      '<text class="topo-text" text-anchor="middle" x="500" y="105">per node ' + net.totalNodeBandwidthGBps.toFixed(1) + ' GB/s · oversub ' + net.fabricOversubscription.toFixed(2) + 'x</text>' +
      '<text class="topo-text" text-anchor="middle" x="500" y="128">instance effective ' + net.instanceBandwidthAfterNumaGBps.toFixed(1) + ' GB/s</text>' +
      '<path class="topo-line-strong" d="M 285 95 L 350 95" marker-end="url(#topoArrow)"></path>' +
      '<path class="topo-line-strong" d="M 650 95 L 715 95" marker-end="url(#topoArrow)"></path>' +
      '<rect class="topo-store" x="350" y="210" width="300" height="70" rx="16"></rect>' +
      '<text class="topo-title" text-anchor="middle" x="500" y="236">Mooncake Store plane</text>' +
      '<text class="topo-text" text-anchor="middle" x="500" y="257">' + storeLine + '</text>' +
      '<text class="topo-small" text-anchor="middle" x="500" y="273">' + storeTrafficLine + '</text>' +
      '<path class="topo-line" stroke-dasharray="4 5" d="M 155 185 L 155 203 L 365 210" marker-end="url(#topoArrow)"></path>' +
      '<path class="topo-line" stroke-dasharray="4 5" d="M 845 185 L 845 203 L 635 210" marker-end="url(#topoArrow)"></path>' +
    '</svg>';
  }

  function renderNetwork(net, selected, pd) {
    const sharedBadge = net.sharedNic
      ? '<span class="badge badge-bad">PD / Store 共享 NIC</span>'
      : '<span class="badge badge-fit">PD / Store 独立 NIC</span>';
    const topologyBadges =
      '<span class="badge badge-neutral">NIC ' + esc(net.nicSpeedGbps) + ' Gb/s × ' + esc(net.nicEfficiencyPct) + '%</span>' +
      '<span class="badge badge-neutral">PD NIC ' + net.pdDedicatedNics + '</span>' +
      '<span class="badge badge-neutral">Store NIC ' + net.storeNicsPerNode + '</span>' +
      (net.numaSpans ? '<span class="badge badge-bad">跨 NUMA</span>' : '<span class="badge badge-fit">实例在单个 NUMA 域内</span>') +
      (net.nvlSpan ? '<span class="badge badge-bad">TP 跨 NVLink 域</span>' : '<span class="badge badge-neutral">TP 在 NVLink 域内</span>');
    const pdBadges = pd
      ? (pd.pInstances !== null && pd.dInstances !== null
          ? '<span class="badge badge-neutral">P 实例 ×' + pd.pInstances + ' / D 实例 ×' + pd.dInstances + '</span>'
          : '') +
        (pd.pNodes !== null && pd.dNodes !== null
          ? '<span class="badge badge-neutral">P 节点 ×' + pd.pNodes + ' / D 节点 ×' + pd.dNodes + '（' + pd.pNodesRatio + '）</span>'
          : '') +
        (pd.usingExampleThroughput ? '<span class="badge badge-bad">P/D 仍用示例吞吐</span>' : '') +
        '<span class="badge badge-neutral">拓扑假设：P/D 同构 TP×PP</span>'
      : '';
    const utilText = formatPct(net.pdTrafficUtilization) + ' / ' + formatPct(net.storeTrafficUtilization);
    $('networkResult').innerHTML =
      '<div class="inline-badges">' + sharedBadge + topologyBadges + pdBadges + '</div>' +
      '<div class="metric-grid four">' +
        '<div class="metric"><span class="metric-label">单 NIC 有效带宽</span><strong>' + net.nicGBps.toFixed(1) + ' GB/s</strong></div>' +
        '<div class="metric"><span class="metric-label">单节点 NIC 总带宽</span><strong>' + net.totalNodeBandwidthGBps.toFixed(1) + ' GB/s</strong></div>' +
        '<div class="metric"><span class="metric-label">PD 可用带宽 / 节点</span><strong>' + net.pdEffectiveNodeBandwidthGBps.toFixed(1) + ' GB/s</strong></div>' +
        '<div class="metric"><span class="metric-label">Store 专用带宽 / 节点</span><strong>' + net.storeDedicatedBandwidthGBps.toFixed(1) + ' GB/s</strong></div>' +
        '<div class="metric"><span class="metric-label">PD 带宽 / GPU</span><strong>' + net.pdPerGpuBandwidthGBps.toFixed(1) + ' GB/s</strong></div>' +
        '<div class="metric"><span class="metric-label">实例有效带宽（NUMA/收敛后）</span><strong>' + net.instanceBandwidthAfterNumaGBps.toFixed(1) + ' GB/s</strong></div>' +
        '<div class="metric"><span class="metric-label">平均 prompt KV transfer</span><strong>' + (net.kvTransferMs === null ? '—' : net.kvTransferMs.toFixed(1) + ' ms') + '</strong></div>' +
        '<div class="metric"><span class="metric-label">PD / Store 流量利用率</span><strong>' + esc(utilText) + '</strong></div>' +
      '</div>' +
      '<p class="hint">' +
        'PD 流量 / P 节点：' + (net.pdTrafficPerPNodeGBps === null ? '—' : net.pdTrafficPerPNodeGBps.toFixed(1) + ' GB/s') +
        ' · Store 流量 / 节点：' + net.storeTrafficGBpsPerNode.toFixed(1) + ' GB/s。' +
        '拓扑节点数按上方取整后的 P/D 实例数生成；连续需求比 ≠ 节点比是冗余/向上取整造成的。' +
        '当前拓扑假设 P/D 使用同一 TP×PP 与同一节点配置；Kimi K3 等大模型实际常是 P/D 异构（例如 prefill TP8/DCP8，decode TP16 或 DP8×(TP4+DCP4)），应分别设置并用实测拓扑核对。' +
        (net.sharedNic
          ? '当前共享 NIC，PD 带宽按“总带宽 − Store 流量”保守估计；独立 NIC 可切断带宽竞争。'
          : '当前 PD / Store 使用独立 NIC，Store 流量不扣减 PD 的专用带宽；仍需关注上层 fabric 竞争和软件 Transfer Engine 隔离。') +
      '</p>';
    $('networkWarnings').innerHTML = warningsHtml(net.warnings, '网络口径暂无显著告警。');
    $('networkApplyHint').textContent = '拓扑有效实例带宽：' + net.instanceBandwidthAfterNumaGBps.toFixed(1) + ' GB/s';
    $('networkDiagram').innerHTML = topologySvg(net, selected, pd);
  }

  function renderPlacement(placement) {
    $('placementRows').innerHTML =
      '<tr><td>随机</td><td>' + placement.randomDistinct.toFixed(1) + '</td><td>' + formatPct(placement.randomAffected) + '</td><td>' + formatPct(placement.randomRemoteFraction) + '</td></tr>' +
      '<tr><td>Local-first 确定性溢出</td><td>' + placement.localDistinct + '</td><td>' + formatPct(placement.localAffected) + '</td><td>' + formatPct(placement.localRemoteFraction) + '</td></tr>';
    $('placementResult').innerHTML =
      '<div class="inline-badges">' +
        '<span class="badge badge-neutral">单副本近似</span>' +
        '<span class="badge badge-neutral">N=' + placement.storeNodes + '</span>' +
        '<span class="badge badge-neutral">B=' + placement.blocksPerRequest + '</span>' +
        '<span class="badge badge-neutral">C=' + placement.localCapacityBlocks + '</span>' +
        '<span class="badge badge-neutral">k=' + placement.failedNodes + '</span>' +
      '</div>' +
      '<p class="hint">随机策略的“命中节点数”按期望计算；“失效节点下受影响请求”是某个请求至少有一块落在失效节点上的概率。' +
      'local-first 的结果是近似：命中节点数 ≈ ceil(B/C)，受影响比例 ≈ 命中节点数 × k / N。' +
      '实际生产还需要考虑多副本、写入并发和 Store 容量竞争；多副本会降低单节点失效影响，但增加网络和容量压力。</p>';
    $('placementWarnings').innerHTML = warningsHtml(placement.warnings, '放置模型暂无显著告警。');
  }

  function renderWarnings(warnings) {
    $('warningList').innerHTML = warningsHtml(warnings, '暂无显著告警。上线前仍请用真实压测确认。');
  }

  function refresh() {
    syncArchFields();
    const model = readModel();
    const hardware = readHardware();
    const workload = readWorkload();
    const selected = { tp: num('tp', 8), pp: num('pp', 1) };
    const ready = model.paramsB > 0;
    const kv = P.kvSize(model, model.kvTokensPerSequence, model.kvSequences);
    const warnings = [];

    if (!ready) warnings.push('请填写模型总参数量（B）后再判断权重显存；config.json 通常不包含该值。');
    if (model.kvTokensPerSequence > model.maxContext) {
      warnings.push('KV 计算的 tokens/序列大于模型 maxContext，结果可能不是实际可分配长度。');
    }
    if (model.architecture === 'mla' && !model.kvLoraRank) {
      warnings.push('MLA 架构需要 kv_lora_rank 和 qk_rope_head_dim；填 0 会得到错误的 KV size。');
    }
    if (model.fullLayers <= 0) {
      warnings.push('fullLayers 为 0，KV 计算会退化为按 layers 计算；混合注意力模型请谨慎。');
    }

    renderKV(kv, model, workload);

    const pd = P.computePD(model, hardware, workload, selected);
    if (ready) {
      const rows = P.enumerateParallelConfigs(model, hardware, workload, {
        maxTp: hardware.maxTp,
        maxPp: hardware.maxPp
      });
      renderCandidates(rows, selected, true);
      renderSelected(pd.selected, true);
      renderPD(pd, model, true);
      warnings.push.apply(warnings, pd.warnings);
      const little = P.computeLittle(model, hardware, workload, pd, selected);
      renderLittle(little, true);
    } else {
      renderCandidates([], selected, false);
      renderSelected(null, false);
      renderPD(pd, model, false);
      renderLittle(null, false);
      warnings.push.apply(warnings, pd.warnings);
    }

    const network = P.computeNetwork(model, hardware, workload, readNetwork(), selected, pd);
    lastNetwork = network;
    renderNetwork(network, pd.selected, pd);

    const placement = P.computePlacement(readPlacement());
    renderPlacement(placement);

    renderWarnings(warnings);
  }

  function applyPreset(key) {
    const preset = P.MODEL_PRESETS[key];
    if (!preset) return;
    $('preset').value = key;
    setValue('modelName', preset.label);
    setValue('architecture', preset.architecture);
    setValue('paramsB', preset.paramsB);
    setValue('layers', preset.layers);
    setValue('heads', preset.heads);
    setValue('kvHeads', preset.kvHeads);
    setValue('headDim', preset.headDim);
    setValue('kvLoraRank', preset.kvLoraRank);
    setValue('qkRopeDim', preset.qkRopeDim);
    setValue('fullLayers', preset.fullLayers);
    setValue('maxContext', preset.maxContext);
    setValue('weightsDtype', preset.weightsDtype);
    setValue('kvDtype', preset.kvDtype);
    $('isMoe').checked = Boolean(preset.moe);
    setValue('kvTokens', Math.min(32768, preset.maxContext));
    setValue('kvSequences', 1);
    setValue('extraKvBytes', preset.extraKvBytes || 0);
    setValue('kvOverrideBytes', preset.kvOverrideBytes || 0);
    setValue('kvFixedBytes', preset.kvFixedBytes || 0);
    setValue('kvFixedReplicationFactor', preset.kvFixedReplicationFactor || 0);
    setValue('kvWindowLayers', preset.kvWindowLayers || 0);
    setValue('kvWindowTokens', preset.kvWindowTokens || 0);
    $('configStatus').innerHTML = '<span class="status-ok">已加载预设：' + esc(preset.label) + '</span>' +
      (preset.note ? '<div class="status-warn">' + esc(preset.note) + '</div>' : '');
    syncArchFields();
    refresh();
  }

  function applyConfigFile(file) {
    const reader = new FileReader();
    reader.onload = function () {
      try {
        const parsed = P.parseConfigJSON(String(reader.result));
        const patch = parsed.patch;
        setValue('modelName', parsed.name);
        setValue('architecture', patch.architecture || 'gqa');
        setValue('paramsB', patch.paramsB === undefined ? '' : patch.paramsB);
        setValue('layers', patch.layers || '');
        setValue('heads', patch.heads || '');
        setValue('kvHeads', patch.kvHeads || '');
        setValue('headDim', patch.headDim || '');
        setValue('kvLoraRank', patch.kvLoraRank || 0);
        setValue('qkRopeDim', patch.qkRopeDim || 0);
        setValue('fullLayers', patch.fullLayers || patch.layers || '');
        setValue('maxContext', patch.maxContext || 4096);
        setValue('weightsDtype', patch.weightsDtype || 'bf16');
        setValue('kvDtype', patch.weightsDtype === 'fp8' ? 'bf16' : (patch.weightsDtype || 'bf16'));
        $('isMoe').checked = Boolean(patch.moe);
        setValue('kvTokens', Math.min(32768, Number(patch.maxContext || 4096)));
        setValue('kvSequences', 1);
        setValue('extraKvBytes', 0);
        setValue('kvOverrideBytes', 0);
        setValue('kvFixedBytes', 0);
        setValue('kvFixedReplicationFactor', 0);
        setValue('kvWindowLayers', 0);
        setValue('kvWindowTokens', 0);
        $('preset').value = 'custom';
        $('configStatus').innerHTML =
          '<span class="status-ok">已解析 config.json：' + esc(parsed.name) + '</span>' +
          (parsed.warnings.length ? '<div class="status-warn">' + parsed.warnings.map(esc).join('<br>') + '</div>' : '');
        syncArchFields();
        refresh();
      } catch (err) {
        $('configStatus').innerHTML = '<span class="status-error">解析失败：' + esc(err.message) + '</span>';
      }
    };
    reader.readAsText(file);
  }

  function setExampleValues() {
    setValue('gpuPreset', 'h200');
    setValue('gpuMemGB', 141);
    setValue('gpusPerNode', 8);
    setValue('nodes', 10);
    setValue('utilizationPct', 90);
    setValue('overheadGB', 4);
    setValue('maxTp', 8);
    setValue('maxPp', 2);
    setValue('maxNumSeqs', 256);
    setValue('weightShardFactor', 0);
    setValue('kvReplicationFactor', 0);
    setValue('tp', 8);
    setValue('pp', 1);
    setValue('inputTokens', 2000);
    setValue('outputTokens', 500);
    setValue('requestRate', 10);
    setValue('prefillThroughput', 20000);
    setValue('decodeThroughput', 2000);
    setValue('headroomPct', 20);
    setValue('extraKvBytes', 0);
    setValue('kvOverrideBytes', 0);
    setValue('kvFixedBytes', 0);
    setValue('kvFixedReplicationFactor', 0);
    setValue('kvWindowLayers', 0);
    setValue('kvWindowTokens', 0);
    setValue('networkBandwidthGBps', 50);
    setValue('kvOverheadPct', 10);
    setValue('ttftMs', 600);
    setValue('tpotMs', 12);
    setValue('nicSpeedGbps', 400);
    setValue('nicEfficiencyPct', 85);
    setValue('nicsPerNode', 8);
    setValue('storeNicsPerNode', 4);
    setValue('storeTrafficGBpsPerNode', 50);
    setValue('oversubscription', 1);
    setValue('numaDomains', 2);
    setValue('gpusPerNuma', 4);
    setValue('nicsPerNuma', 4);
    setValue('numaPenaltyPct', 10);
    setValue('nvlDomainGpus', 8);
    setValue('storeNodes', 64);
    setValue('blocksPerRequest', 256);
    setValue('localCapacityBlocks', 64);
    setValue('failedNodes', 1);
  }

  function loadExample() {
    applyPreset('llama31_70b');
    setExampleValues();
    $('configStatus').innerHTML = '<span class="status-ok">已加载示例：Llama-3.1-70B / 8×H200 / 10 节点 / 示例吞吐（请替换成压测值）</span>';
    refresh();
  }

  function init() {
    Object.keys(P.MODEL_PRESETS).forEach(function (key) {
      const opt = document.createElement('option');
      opt.value = key;
      opt.textContent = P.MODEL_PRESETS[key].label;
      $('preset').appendChild(opt);
    });
    Object.keys(P.GPU_PRESETS).forEach(function (key) {
      const opt = document.createElement('option');
      opt.value = key;
      opt.textContent = P.GPU_PRESETS[key].label;
      $('gpuPreset').appendChild(opt);
    });

    $('preset').addEventListener('change', function () {
      if ($('preset').value !== 'custom') applyPreset($('preset').value);
    });
    $('gpuPreset').addEventListener('change', function () {
      const key = $('gpuPreset').value;
      if (key && key !== 'custom' && P.GPU_PRESETS[key]) {
        setValue('gpuMemGB', P.GPU_PRESETS[key].memoryGB);
      }
      refresh();
    });
    $('configFile').addEventListener('change', function (evt) {
      const file = evt.target.files && evt.target.files[0];
      if (file) applyConfigFile(file);
    });
    $('loadExample').addEventListener('click', loadExample);
    $('applyNetworkBandwidth').addEventListener('click', function () {
      if (lastNetwork && lastNetwork.instanceBandwidthAfterNumaGBps > 0) {
        setValue('networkBandwidthGBps', lastNetwork.instanceBandwidthAfterNumaGBps.toFixed(2));
        refresh();
      }
    });
    $('candidateRows').addEventListener('click', function (evt) {
      const row = evt.target.closest('tr[data-tp]');
      if (!row) return;
      setValue('tp', row.getAttribute('data-tp'));
      setValue('pp', row.getAttribute('data-pp'));
      refresh();
    });
    $('candidateRows').addEventListener('keydown', function (evt) {
      if (evt.key !== 'Enter' && evt.key !== ' ') return;
      const row = evt.target.closest('tr[data-tp]');
      if (!row) return;
      evt.preventDefault();
      setValue('tp', row.getAttribute('data-tp'));
      setValue('pp', row.getAttribute('data-pp'));
      refresh();
    });

    document.querySelectorAll('input, select').forEach(function (el) {
      if (['preset', 'gpuPreset', 'configFile'].indexOf(el.id) !== -1) return;
      el.addEventListener('input', refresh);
      el.addEventListener('change', refresh);
    });

    $('gpuPreset').value = 'h200';
    applyPreset('llama31_70b');
    setExampleValues();
    refresh();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
