/* ==========================================================
   CRM QBONITA — FRONTEND MULTI-LOJA & PERMISSÕES (APP.JS)
   ========================================================== */

const state = {
  raw: null,
  somAtivo: false,
  criticosConhecidos: new Set(),
  primeiraCarga: true,
  configPreenchida: false,
  qrInstanciaAtual: null,
  chatLeadAtual: null,
  relatorioAtual: null,
  historicoRelatorios: [],
  historicoRelatoriosCarregado: false
};

// ==========================================================
// HELPERS UTILITÁRIOS
// ==========================================================
function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatarDuracao(minutos) {
  const mTotal = Math.max(0, Math.floor(minutos));
  if (mTotal < 60) return `${mTotal} min`;
  const h = Math.floor(mTotal / 60);
  const m = mTotal % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function calcularMinutosUteis(inicioIso, fimMs, cfg) {
  const inicioMs = new Date(inicioIso).getTime();
  if (!Number.isFinite(inicioMs) || !Number.isFinite(fimMs) || fimMs <= inicioMs) return 0;

  const diasFuncionamento = Array.isArray(cfg?.dias_funcionamento)
    ? cfg.dias_funcionamento
    : [1, 2, 3, 4, 5, 6];
  const abertura = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(cfg?.horario_abertura || '08:30');
  const fechamento = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(cfg?.horario_fechamento || '17:00');
  if (!abertura || !fechamento) return 0;

  let totalMs = 0;
  const dia = new Date(inicioMs);
  dia.setHours(0, 0, 0, 0);

  while (dia.getTime() <= fimMs) {
    if (diasFuncionamento.includes(dia.getDay())) {
      const inicioJanela = new Date(dia);
      inicioJanela.setHours(Number(abertura[1]), Number(abertura[2]), 0, 0);
      const fimJanela = new Date(dia);
      fimJanela.setHours(Number(fechamento[1]), Number(fechamento[2]), 0, 0);
      const inicioIntersecao = Math.max(inicioMs, inicioJanela.getTime());
      const fimIntersecao = Math.min(fimMs, fimJanela.getTime());
      if (fimIntersecao > inicioIntersecao) totalMs += fimIntersecao - inicioIntersecao;
    }
    dia.setDate(dia.getDate() + 1);
  }

  return totalMs / 60000;
}

function formatarHora(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  const hoje = new Date();
  const mesmoDia =
    d.getDate() === hoje.getDate() &&
    d.getMonth() === hoje.getMonth() &&
    d.getFullYear() === hoje.getFullYear();

  const hora = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  if (mesmoDia) return hora;
  const dia = d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
  return `${dia} ${hora}`;
}

function formatarTelefone(telefone) {
  const digitos = String(telefone || '').replace(/\D/g, '');
  const nacional = digitos.startsWith('55') ? digitos.slice(2) : digitos;
  if (nacional.length === 11) {
    return `+55 (${nacional.slice(0, 2)}) ${nacional.slice(2, 7)}-${nacional.slice(7)}`;
  }
  if (nacional.length === 10) {
    return `+55 (${nacional.slice(0, 2)}) ${nacional.slice(2, 6)}-${nacional.slice(6)}`;
  }
  return digitos || 'Não configurado';
}

function showToast(mensagem, tipo = 'info') {
  const container = document.getElementById('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${tipo}`;
  el.textContent = mensagem;
  container.appendChild(el);

  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    el.style.transition = 'all 0.2s ease';
    setTimeout(() => el.remove(), 220);
  }, 3500);
}

function tocarAlertaSonoro() {
  if (!state.somAtivo) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    [587.33, 880].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.001, ctx.currentTime + idx * 0.16);
      gain.gain.exponentialRampToValueAtTime(0.14, ctx.currentTime + idx * 0.16 + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + idx * 0.16 + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(ctx.currentTime + idx * 0.16);
      osc.stop(ctx.currentTime + idx * 0.16 + 0.36);
    });
  } catch {
    // Áudio bloqueado antes de interação
  }
}

function nomeLojaPorId(lojaId) {
  if (!state.raw || !lojaId) return 'Sem loja';
  const loja = state.raw.lojas.find(l => String(l.id) === String(lojaId));
  return loja ? loja.nome : 'Sem loja';
}

// ==========================================================
// CLASSIFICAÇÃO E AGRUPAMENTO DE CLIENTES ÚNICOS
// ==========================================================
function classificarLead(lead, agoraMs, cfg) {
  const isPendente = lead.status === 'aguardando_resposta' || lead.status === 'vacuo';

  if (isPendente) {
    const min = calcularMinutosUteis(lead.primeira_msg_cliente_em || lead.criado_em, agoraMs, cfg);

    if (min >= cfg.tempo_critico_min) {
      return {
        nivel: 'critico',
        minutos: min,
        badgeClass: 'badge-red',
        badgeText: '🚨 CRÍTICO',
        tip: `Cliente esperando há ${formatarDuracao(min)} (limite crítico: ${cfg.tempo_critico_min} min).`
      };
    }
    if (min >= cfg.tempo_atencao_min) {
      return {
        nivel: 'moderado',
        minutos: min,
        badgeClass: 'badge-orange',
        badgeText: '⚠️ MODERADO',
        tip: `Cliente esperando há ${formatarDuracao(min)} (entre ${cfg.tempo_atencao_min} e ${cfg.tempo_critico_min - 1} min).`
      };
    }
    return {
      nivel: 'ok',
      minutos: min,
      badgeClass: 'badge-yellow',
      badgeText: '🟡 OK / RECENTE',
      tip: `Cliente chamou há ${formatarDuracao(min)} (dentro do prazo de ${cfg.tempo_atencao_min} min).`
    };
  }

  if (lead.status === 'respondido') {
    let minResp = null;
    if (lead.primeira_msg_cliente_em && lead.respondido_em) {
      minResp = calcularMinutosUteis(lead.primeira_msg_cliente_em, new Date(lead.respondido_em).getTime(), cfg);
    }
    return {
      nivel: 'respondido',
      minutos: minResp,
      badgeClass: 'badge-green',
      badgeText: '✅ RESPONDIDO',
      tip: minResp !== null ? `Respondido em ${formatarDuracao(minResp)}.` : 'Atendimento concluído.'
    };
  }

  return {
    nivel: 'clicou',
    minutos: null,
    badgeClass: 'badge-gray',
    badgeText: '🔗 SÓ CLICOU',
    tip: 'Clicou no link da roleta, mas ainda não mandou mensagem.'
  };
}

function obterPendentesUnicos(leads, agoraMs, cfg) {
  const mapa = new Map();

  for (const l of leads) {
    if (l.status !== 'aguardando_resposta' && l.status !== 'vacuo') continue;
    const chave = `${l.vendedora_id}:${l.telefone_cliente || l.id}`;
    const info = classificarLead(l, agoraMs, cfg);

    if (!mapa.has(chave)) {
      mapa.set(chave, { ...l, info });
    } else {
      const atual = mapa.get(chave);
      if (info.minutos > atual.info.minutos) {
        mapa.set(chave, {
          ...l,
          ultima_mensagem: atual.ultima_mensagem || l.ultima_mensagem,
          info
        });
      }
    }
  }

  return Array.from(mapa.values()).sort((a, b) => b.info.minutos - a.info.minutos);
}

// ==========================================================
// CARREGAMENTO DA API & ADAPTAÇÃO DE PERFIL
// ==========================================================
async function carregarDashboard() {
  const periodo = document.getElementById('filtroPeriodo').value;
  try {
    const res = await fetch(`/api/dashboard?periodo=${encodeURIComponent(periodo)}`);
    if (res.status === 401) {
      window.location.href = '/login';
      return;
    }
    if (!res.ok) throw new Error('Falha na API');
    const data = await res.json();
    state.raw = data;

    aplicarPermissoesUsuario(data.user);
    atualizarStatusTopo(data);
    preencherSelectsDinamicos(data);
    preencherConfigForm(data.config);
    verificarNovosCriticos(data);
    renderizarTudo();
  } catch (err) {
    console.error(err);
    const badge = document.getElementById('badgeAtualizacao');
    badge.className = 'pill pill-danger';
    badge.textContent = '⚠️ Erro de conexão';
  }
}

function aplicarPermissoesUsuario(user) {
  if (!user) return;
  const isAdmin = user.perfil === 'admin';

  document.querySelectorAll('.admin-only').forEach(el => {
    el.classList.toggle('hidden', !isAdmin);
  });

  const filterBar = document.getElementById('filterBar');
  filterBar.classList.toggle('with-store', isAdmin);

  const badgeUser = document.getElementById('badgeUsuario');
  if (isAdmin) {
    badgeUser.className = 'pill pill-success';
    badgeUser.textContent = `👑 ${user.nome} (Admin)`;
    document.getElementById('brandSub').textContent = 'Visão Geral • Todas as Unidades';
  } else {
    const nomeUnidade = user.loja_nome || 'Sem unidade';
    badgeUser.className = 'pill pill-warning';
    badgeUser.textContent = `🏪 ${user.nome} • ${nomeUnidade}`;
    document.getElementById('brandSub').textContent = `Supervisão • ${nomeUnidade}`;
    document.getElementById('descEquipe').textContent =
      'Você pode pausar ou ativar as vendedoras da sua unidade na roleta (ex: horário de almoço ou folga).';
  }
}

function atualizarStatusTopo(data) {
  const badgeEvo = document.getElementById('badgeEvolution');
  if (data.evolutionOnline) {
    badgeEvo.className = 'pill pill-success';
    badgeEvo.textContent = '● Evolution Online';
  } else {
    badgeEvo.className = 'pill pill-danger';
    badgeEvo.textContent = '● Evolution Offline';
  }

  const badgeAlerta = document.getElementById('badgeAlertaInstancia');
  if (badgeAlerta) {
    const conectada = data.alertaInstanciaConectada === true;
    badgeAlerta.className = `badge ${conectada ? 'badge-green' : 'badge-red'}`;
    badgeAlerta.textContent = conectada ? '🟢 WhatsApp Disparador Online' : '🔴 Desconectado';
  }

  const badgeAt = document.getElementById('badgeAtualizacao');
  badgeAt.className = 'pill pill-neutral';
  badgeAt.textContent = `⏱️ ${new Date().toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  })}`;

  const cfg = data.config;
  document.getElementById('labelMinCritico').textContent = `+${cfg.tempo_critico_min}m`;
  document.getElementById('labelMinModerado').textContent = `${cfg.tempo_atencao_min}–${cfg.tempo_critico_min - 1}m`;
  document.getElementById('labelMinOk').textContent = `<${cfg.tempo_atencao_min}m`;
}

function preencherSelectsDinamicos(data) {
  // 1. Select de filtro de Loja
  const selLoja = document.getElementById('filtroLoja');
  const lojaAtual = selLoja.value;
  selLoja.innerHTML = [
    '<option value="todas">Todas as lojas</option>',
    ...data.lojas.map(l => `<option value="${l.id}">${escapeHtml(l.nome)}</option>`)
  ].join('');
  if ([...selLoja.options].some(o => o.value === lojaAtual)) {
    selLoja.value = lojaAtual;
  }

  // 2. Selects de seleção de loja nos formulários e modais
  const opcoesLojasObrigatorio = data.lojas
    .map(l => `<option value="${l.id}">${escapeHtml(l.nome)}</option>`)
    .join('');

  ['inputVendLoja', 'editVendLoja', 'inputUserLoja', 'editUserLoja'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    const valAntigo = el.value;
    el.innerHTML = opcoesLojasObrigatorio;
    if ([...el.options].some(o => o.value === valAntigo)) {
      el.value = valAntigo;
    }
  });

  // Gerador de links por loja
  const selLinkLoja = document.getElementById('linkLoja');
  if (selLinkLoja) {
    const valLink = selLinkLoja.value;
    selLinkLoja.innerHTML = [
      '<option value="">Todas as lojas juntas</option>',
      ...data.lojas.map(l => `<option value="${l.id}">${escapeHtml(l.nome)}</option>`)
    ].join('');
    if ([...selLinkLoja.options].some(o => o.value === valLink)) {
      selLinkLoja.value = valLink;
    }
  }

  // 3. Select de filtro de Vendedora (respeitando filtro de loja se ativo)
  const selVend = document.getElementById('filtroVendedora');
  const vendAtual = selVend.value;
  const lojaFiltro = selLoja.value;
  const vendedorasFiltradas =
    lojaFiltro === 'todas'
      ? data.vendedoras
      : data.vendedoras.filter(v => String(v.loja_id) === lojaFiltro);

  selVend.innerHTML = [
    '<option value="todas">Todas as vendedoras</option>',
    ...vendedorasFiltradas.map(v => `<option value="${v.id}">${escapeHtml(v.nome)}</option>`)
  ].join('');
  if ([...selVend.options].some(o => o.value === vendAtual)) {
    selVend.value = vendAtual;
  }

  // 4. Select de Origens
  const selOrig = document.getElementById('filtroOrigem');
  const origAtual = selOrig.value;
  const origensSet = new Set(['instagram', 'direto_whatsapp']);
  for (const l of data.leads) {
    if (l.origem) origensSet.add(l.origem);
  }
  selOrig.innerHTML = [
    '<option value="todas">Todas as origens</option>',
    ...[...origensSet].map(o => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`)
  ].join('');
  if ([...selOrig.options].some(o => o.value === origAtual)) {
    selOrig.value = origAtual;
  }

  const selIaLoja = document.getElementById('iaFiltroLoja');
  if (selIaLoja) {
    const lojaIaAtual = selIaLoja.value;
    selIaLoja.innerHTML = [
      '<option value="">Todas as Unidades</option>',
      ...data.lojas.map(loja =>
        `<option value="${escapeHtml(loja.id)}">${escapeHtml(loja.nome)}</option>`
      )
    ].join('');
    if ([...selIaLoja.options].some(option => option.value === lojaIaAtual)) {
      selIaLoja.value = lojaIaAtual;
    }
  }

}

function formatarMarkdownSimples(markdown) {
  const linhas = escapeHtml(markdown).split(/\r?\n/);
  const html = [];
  let listaAberta = false;
  const fecharLista = () => {
    if (listaAberta) {
      html.push('</ul>');
      listaAberta = false;
    }
  };

  for (const linha of linhas) {
    const texto = linha.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    const titulo = texto.match(/^###\s+(.+)$/);
    const item = texto.match(/^-\s+(.+)$/);
    if (titulo) {
      fecharLista();
      html.push(`<h3>${titulo[1]}</h3>`);
    } else if (item) {
      if (!listaAberta) {
        html.push('<ul>');
        listaAberta = true;
      }
      html.push(`<li>${item[1]}</li>`);
    } else {
      fecharLista();
      if (texto.trim()) html.push(`<p>${texto}</p>`);
    }
  }
  fecharLista();
  return html.join('');
}

function renderizarHistoricoRelatorios() {
  const lista = document.getElementById('iaHistoricoLista');
  if (state.historicoRelatorios.length === 0) {
    lista.innerHTML = '<p class="empty-state">Nenhum relatório salvo.</p>';
    return;
  }

  lista.innerHTML = state.historicoRelatorios.map(relatorio => {
    const loja = Array.isArray(relatorio.lojas) ? relatorio.lojas[0] : relatorio.lojas;
    const titulo = loja?.nome || 'Todas as Unidades';
    const criadoEm = relatorio.criado_em
      ? new Date(relatorio.criado_em).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })
      : '';
    const ativo = String(state.relatorioAtual?.id) === String(relatorio.id);
    return `
      <button type="button" class="ia-historico-item ${ativo ? 'active' : ''}" data-action="abrir-relatorio-ia" data-id="${escapeHtml(relatorio.id)}">
        <strong>${escapeHtml(titulo)}</strong>
        <span>${escapeHtml(String(relatorio.periodo_dias))} dias · ${escapeHtml(criadoEm)}</span>
      </button>
    `;
  }).join('');
}

function exibirRelatorioIA(relatorio) {
  state.relatorioAtual = relatorio;
  const loja = Array.isArray(relatorio.lojas) ? relatorio.lojas[0] : relatorio.lojas;
  document.getElementById('iaRelatorioTitulo').textContent = loja?.nome
    ? `Diagnóstico · ${loja.nome}`
    : 'Diagnóstico · Todas as Unidades';
  document.getElementById('iaRelatorioMetadata').textContent =
    `${relatorio.periodo_dias} dias${relatorio.criado_em ? ` · ${new Date(relatorio.criado_em).toLocaleString('pt-BR')}` : ''}`;
  const resultado = document.getElementById('iaRelatorioResultado');
  resultado.classList.remove('empty-state');
  resultado.innerHTML = formatarMarkdownSimples(relatorio.conteudo || '');
  document.getElementById('btnEnviarRelatorioAdmin').disabled = false;
  const btnGerente = document.getElementById('btnEnviarRelatorioGerente');
  btnGerente.disabled = false;
  btnGerente.classList.toggle('hidden', !relatorio.loja_id);
  renderizarHistoricoRelatorios();
}

async function carregarHistoricoRelatorios() {
  if (state.historicoRelatoriosCarregado) return;
  state.historicoRelatoriosCarregado = true;
  const lista = document.getElementById('iaHistoricoLista');
  lista.innerHTML = '<p class="empty-state">Carregando relatórios...</p>';
  try {
    const res = await fetch('/api/relatorios-ia');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Falha ao carregar o histórico.');
    state.historicoRelatorios = data;
    renderizarHistoricoRelatorios();
  } catch (err) {
    state.historicoRelatoriosCarregado = false;
    lista.innerHTML = `<p class="empty-state">${escapeHtml(err.message)}</p>`;
  }
}

async function enviarRelatorioIA(enviarGerente) {
  if (!state.relatorioAtual) return;
  try {
    const res = await fetch(`/api/relatorios-ia/${encodeURIComponent(state.relatorioAtual.id)}/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enviarGerente })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Falha ao enviar o relatório.');
    showToast(enviarGerente ? '📲 Relatório enviado para a gerente!' : '📲 Relatório enviado para seu WhatsApp!', 'success');
  } catch (err) {
    showToast(`Erro: ${err.message}`, 'error');
  }
}

function preencherConfigForm(cfg) {
  if (state.configPreenchida || !cfg) return;
  document.getElementById('cfgAtencao').value = cfg.tempo_atencao_min;
  document.getElementById('cfgCritico').value = cfg.tempo_critico_min;
  document.getElementById('cfgMensagem').value = cfg.mensagem_roleta;
  document.getElementById('cfgAbertura').value = cfg.horario_abertura || '08:30';
  document.getElementById('cfgFechamento').value = cfg.horario_fechamento || '17:00';
  const diasFuncionamento = cfg.dias_funcionamento || [1, 2, 3, 4, 5, 6];
  document.querySelectorAll('input[name="cfgDia"]').forEach(input => {
    input.checked = diasFuncionamento.includes(Number(input.value));
  });
  document.getElementById('cfgAlertaAtivo').checked = Boolean(cfg.alerta_ativo);
  document.getElementById('cfgAlertaAdmin').value = cfg.alerta_telefone_admin || '';
  state.configPreenchida = true;
}

function verificarNovosCriticos(data) {
  const pendentes = obterPendentesUnicos(data.leads, data.agora, data.config);
  const criticosAtuais = pendentes.filter(p => p.info.nivel === 'critico');

  let temNovo = false;
  const novoSet = new Set();

  for (const c of criticosAtuais) {
    const chave = `${c.vendedora_id}:${c.telefone_cliente}`;
    novoSet.add(chave);
    if (!state.primeiraCarga && !state.criticosConhecidos.has(chave)) {
      temNovo = true;
    }
  }

  state.criticosConhecidos = novoSet;
  state.primeiraCarga = false;

  const tabBadge = document.getElementById('tabBadgeCritico');
  if (criticosAtuais.length > 0) {
    tabBadge.textContent = criticosAtuais.length;
    tabBadge.classList.remove('hidden');
  } else {
    tabBadge.classList.add('hidden');
  }

  document.getElementById('tabBadgeEquipe').textContent = data.vendedoras.length;

  if (temNovo) {
    tocarAlertaSonoro();
    showToast('🚨 Nova cliente entrou no nível Crítico sem resposta!', 'error');
  }
}

// ==========================================================
// FILTRAGEM & RENDERIZAÇÃO
// ==========================================================
function obterFiltrosAtivos() {
  return {
    loja: document.getElementById('filtroLoja').value || 'todas',
    vendedora: document.getElementById('filtroVendedora').value || 'todas',
    nivel: document.getElementById('filtroNivel').value || 'pendentes',
    origem: document.getElementById('filtroOrigem').value || 'todas',
    busca: document.getElementById('filtroBusca').value.trim().toLowerCase()
  };
}

function filtrarLista(lista, filtros) {
  return lista.filter(item => {
    if (filtros.loja !== 'todas' && String(item.vendedoras?.loja_id) !== filtros.loja) {
      return false;
    }
    if (filtros.vendedora !== 'todas' && String(item.vendedora_id) !== filtros.vendedora) {
      return false;
    }
    if (filtros.origem !== 'todas' && item.origem !== filtros.origem) {
      return false;
    }
    if (filtros.busca) {
      const tel = (item.telefone_cliente || '').toLowerCase();
      const msg = (item.ultima_mensagem || '').toLowerCase();
      const vend = (item.vendedoras?.nome || '').toLowerCase();
      if (!tel.includes(filtros.busca) && !msg.includes(filtros.busca) && !vend.includes(filtros.busca)) {
        return false;
      }
    }
    return true;
  });
}

function renderizarTudo() {
  if (!state.raw) return;
  const { agora, config, vendedoras, leads, ignorados, lojas, usuarios, user } = state.raw;
  const isAdmin = user?.perfil === 'admin';
  const filtros = obterFiltrosAtivos();

  const leadsBaseKpi = filtrarLista(leads, { ...filtros, nivel: 'todos' });
  const pendentesUnicosKpi = obterPendentesUnicos(leadsBaseKpi, agora, config);

  const qtdCritico = pendentesUnicosKpi.filter(l => l.info.nivel === 'critico').length;
  const qtdModerado = pendentesUnicosKpi.filter(l => l.info.nivel === 'moderado').length;
  const qtdOk = pendentesUnicosKpi.filter(l => l.info.nivel === 'ok').length;
  const respondidosKpi = leadsBaseKpi.filter(l => l.status === 'respondido');

  document.getElementById('kpiCritico').textContent = qtdCritico;
  document.getElementById('kpiModerado').textContent = qtdModerado;
  document.getElementById('kpiOk').textContent = qtdOk;
  document.getElementById('kpiRespondidos').textContent = respondidosKpi.length;

  const comTempo = respondidosKpi.filter(l => l.primeira_msg_cliente_em && l.respondido_em);
  if (comTempo.length > 0) {
    const soma = comTempo.reduce((acc, l) => {
      return acc + calcularMinutosUteis(l.primeira_msg_cliente_em, new Date(l.respondido_em).getTime(), config);
    }, 0);
    document.getElementById('kpiTempoMedio').textContent = formatarDuracao(Math.round(soma / comTempo.length));
  } else {
    document.getElementById('kpiTempoMedio').textContent = '-';
  }

  const totalQueChamaram = respondidosKpi.length + pendentesUnicosKpi.length;
  if (totalQueChamaram > 0) {
    const taxa = Math.round((respondidosKpi.length / totalQueChamaram) * 100);
    document.getElementById('kpiTaxaResposta').textContent = `${taxa}%`;
  } else {
    document.getElementById('kpiTaxaResposta').textContent = '-';
  }

  document.querySelectorAll('.kpi-card[data-quick-filter]').forEach(card => {
    card.classList.toggle('active-filter', card.dataset.quickFilter === filtros.nivel);
  });

  renderizarRadar(leads, agora, config, filtros, isAdmin);
  renderizarResumoVendedoras(vendedoras, leads, agora, config, filtros);
  renderizarHistorico(leads, agora, config, filtros);
  renderizarEquipe(vendedoras, lojas, isAdmin);

  if (isAdmin) {
    renderizarPlacarLojas(lojas, vendedoras, leads, agora, config, filtros);
    renderizarLojas(lojas, vendedoras);
    renderizarUsuarios(usuarios);
    renderizarIgnorados(ignorados);
  }
}

function renderizarPlacarLojas(lojas, vendedoras, leads, agora, config, filtros) {
  const tbody = document.getElementById('tbodyPlacarLojas');
  const vendedoresPorId = new Map(vendedoras.map(v => [String(v.id), v]));
  const leadsFiltrados = filtrarLista(leads, { ...filtros, loja: 'todas', nivel: 'todos' });

  if (!lojas.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-state">Nenhuma unidade cadastrada.</td></tr>';
    return;
  }

  tbody.innerHTML = lojas.map(loja => {
    const equipeLoja = vendedoras.filter(v => String(v.loja_id) === String(loja.id));
    const leadsLoja = leadsFiltrados.filter(lead => {
      const lojaId = lead.vendedoras?.loja_id ?? vendedoresPorId.get(String(lead.vendedora_id))?.loja_id;
      return String(lojaId) === String(loja.id);
    });
    const pendentes = obterPendentesUnicos(leadsLoja, agora, config);
    const criticos = pendentes.filter(lead => lead.info.nivel === 'critico').length;
    const moderados = pendentes.filter(lead => lead.info.nivel === 'moderado').length;
    const respondidos = leadsLoja.filter(lead => lead.status === 'respondido');
    const comTempo = respondidos.filter(lead => lead.primeira_msg_cliente_em && lead.respondido_em);
    const media = comTempo.length
      ? formatarDuracao(Math.round(comTempo.reduce((soma, lead) => {
          return soma + calcularMinutosUteis(
            lead.primeira_msg_cliente_em,
            new Date(lead.respondido_em).getTime(),
            config
          );
        }, 0) / comTempo.length))
      : '-';
    const totalChamaram = respondidos.length + pendentes.length;
    const taxa = totalChamaram ? `${Math.round((respondidos.length / totalChamaram) * 100)}%` : '-';

    return `
      <tr class="row-clickable" data-action="filtrar-loja" data-id="${loja.id}">
        <td><strong>${escapeHtml(loja.nome)}</strong></td>
        <td>${equipeLoja.filter(v => v.conectado).length}/${equipeLoja.length} online</td>
        <td>${criticos}</td>
        <td>${moderados}</td>
        <td>${respondidos.length}</td>
        <td>${media}</td>
        <td>${taxa}</td>
      </tr>
    `;
  }).join('');
}

function renderizarRadar(leads, agora, config, filtros, isAdmin) {
  const tbody = document.getElementById('tbodyRadar');
  const titulo = document.getElementById('tituloRadar');
  const contador = document.getElementById('contadorRadar');

  let registros = [];

  if (['pendentes', 'critico', 'moderado', 'ok'].includes(filtros.nivel)) {
    titulo.textContent = '🔥 Radar de Clientes sem Resposta';
    const unicos = obterPendentesUnicos(leads, agora, config);
    const filtrados = filtrarLista(unicos, filtros);
    registros =
      filtros.nivel === 'pendentes'
        ? filtrados
        : filtrados.filter(item => item.info.nivel === filtros.nivel);
  } else {
    titulo.textContent = '📋 Atendimentos Filtrados';
    const filtrados = filtrarLista(leads, filtros).map(l => ({
      ...l,
      info: classificarLead(l, agora, config)
    }));
    registros =
      filtros.nivel === 'todos'
        ? filtrados
        : filtrados.filter(item => item.info.nivel === filtros.nivel);
  }

  contador.textContent = `${registros.length} ${registros.length === 1 ? 'registro' : 'registros'}`;

  if (registros.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="8" class="empty-state">
          ✅ Nenhum atendimento encontrado para os filtros selecionados.
        </td>
      </tr>
    `;
    return;
  }

  tbody.innerHTML = registros
    .map(l => {
      const isPendente = l.status === 'aguardando_resposta' || l.status === 'vacuo';
      const tempoTxt =
        l.info.minutos !== null
          ? isPendente
            ? `há ${formatarDuracao(l.info.minutos)}`
            : `em ${formatarDuracao(l.info.minutos)}`
          : '-';

      const msgPreview = l.ultima_mensagem
        ? escapeHtml(l.ultima_mensagem)
        : '<span style="color:var(--text-muted)">Sem prévia de texto</span>';

      const unidadeTxt = nomeLojaPorId(l.vendedoras?.loja_id);

      return `
        <tr>
          <td>
            <span class="badge ${l.info.badgeClass}" data-tip="${escapeHtml(l.info.tip)}">
              ${l.info.badgeText}
            </span>
          </td>
          <td><strong>${tempoTxt}</strong></td>
          <td>${escapeHtml(l.vendedoras?.nome || '-')}</td>
          <td><span class="badge badge-blue">${escapeHtml(unidadeTxt)}</span></td>
          <td class="mono">${escapeHtml(l.telefone_cliente || 'Só clicou no link')}</td>
          <td class="msg-preview" title="${escapeHtml(l.ultima_mensagem || '')}">${msgPreview}</td>
          <td><span class="badge badge-gray">${escapeHtml(l.origem)}</span></td>
          <td>
            <div class="actions-cell">
              ${
                l.telefone_cliente
                  ? `<button type="button" class="btn btn-ghost btn-sm" data-action="ver-chat" data-id="${l.id}">💬 Chat</button>`
                  : ''
              }
              ${
                isPendente
                  ? `<button type="button" class="btn btn-success btn-sm" data-action="resolver" data-id="${l.id}">✅ Dispensar</button>`
                  : ''
              }
              ${
                isAdmin && l.telefone_cliente
                  ? `<button type="button" class="btn btn-danger-outline btn-sm" data-action="ignorar" data-telefone="${escapeHtml(l.telefone_cliente)}">🚫 Ignorar</button>`
                  : ''
              }
            </div>
          </td>
        </tr>
      `;
    })
    .join('');
}

function renderizarResumoVendedoras(vendedoras, leads, agora, config, filtros) {
  const tbody = document.getElementById('tbodyResumoVendedoras');
  const listaV =
    filtros.loja === 'todas'
      ? vendedoras
      : vendedoras.filter(v => String(v.loja_id) === filtros.loja);

  if (!listaV || listaV.length === 0) {
    tbody.innerHTML = '<tr><td colspan="9" class="empty-state">Nenhuma vendedora nesta unidade.</td></tr>';
    return;
  }

  const pendentesUnicos = obterPendentesUnicos(leads, agora, config);

  tbody.innerHTML = listaV
    .map(v => {
      const pendV = pendentesUnicos.filter(l => l.vendedora_id === v.id);
      const crit = pendV.filter(l => l.info.nivel === 'critico').length;
      const mod = pendV.filter(l => l.info.nivel === 'moderado').length;
      const ok = pendV.filter(l => l.info.nivel === 'ok').length;

      const respV = leads.filter(l => l.vendedora_id === v.id && l.status === 'respondido');
      const comTempo = respV.filter(l => l.primeira_msg_cliente_em && l.respondido_em);
      let mediaTxt = '-';
      if (comTempo.length > 0) {
        const soma = comTempo.reduce((acc, l) => {
          return acc + calcularMinutosUteis(l.primeira_msg_cliente_em, new Date(l.respondido_em).getTime(), config);
        }, 0);
        mediaTxt = formatarDuracao(Math.round(soma / comTempo.length));
      }

      let saudeBadge = '<span class="badge badge-green">🟢 Em dia</span>';
      if (!v.conectado) {
        saudeBadge = '<span class="badge badge-gray">🔌 Offline</span>';
      } else if (crit > 0) {
        saudeBadge = '<span class="badge badge-red">🚨 Crítico</span>';
      } else if (mod > 0) {
        saudeBadge = '<span class="badge badge-orange">⚠️ Atenção</span>';
      }

      const selecionada = String(v.id) === filtros.vendedora;

      return `
        <tr class="row-clickable" data-action="filtrar-vend" data-id="${v.id}" style="${
          selecionada ? 'background: rgba(99, 102, 241, 0.14);' : ''
        }">
          <td><strong>${escapeHtml(v.nome)}</strong> ${selecionada ? '🔹' : ''}</td>
          <td><span class="badge badge-blue">${escapeHtml(v.loja_nome)}</span></td>
          <td>
            <span class="dot ${v.conectado ? 'dot-online' : 'dot-offline'}"></span>
            ${v.conectado ? 'Online' : 'Offline'}
          </td>
          <td>${crit > 0 ? `<span class="badge badge-red">${crit}</span>` : '0'}</td>
          <td>${mod > 0 ? `<span class="badge badge-orange">${mod}</span>` : '0'}</td>
          <td>${ok > 0 ? `<span class="badge badge-yellow">${ok}</span>` : '0'}</td>
          <td><strong>${respV.length}</strong></td>
          <td>${mediaTxt}</td>
          <td>${saudeBadge}</td>
        </tr>
      `;
    })
    .join('');
}

function renderizarHistorico(leads, agora, config, filtros) {
  const tbody = document.getElementById('tbodyHistorico');
  const contador = document.getElementById('contadorHistorico');

  const filtrados = filtrarLista(leads, { ...filtros, nivel: 'todos' });
  contador.textContent = `${filtrados.length} registros`;

  if (filtrados.length === 0) {
    tbody.innerHTML = '<tr><td colspan="10" class="empty-state">Nenhum registro no histórico.</td></tr>';
    return;
  }

  tbody.innerHTML = filtrados
    .slice(0, 150)
    .map(l => {
      const info = classificarLead(l, agora, config);
      const isPendente = l.status === 'aguardando_resposta' || l.status === 'vacuo';
      const tempoTxt =
        info.minutos !== null
          ? isPendente
            ? `há ${formatarDuracao(info.minutos)}`
            : `em ${formatarDuracao(info.minutos)}`
          : '-';

      return `
        <tr>
          <td class="mono">#${l.id}</td>
          <td>${escapeHtml(l.vendedoras?.nome || '-')}</td>
          <td><span class="badge badge-blue">${escapeHtml(nomeLojaPorId(l.vendedoras?.loja_id))}</span></td>
          <td class="mono">${escapeHtml(l.telefone_cliente || 'Só clicou no link')}</td>
          <td class="msg-preview" title="${escapeHtml(l.ultima_mensagem || '')}">${escapeHtml(
        l.ultima_mensagem || '-'
      )}</td>
          <td><span class="badge badge-gray">${escapeHtml(l.origem)}</span></td>
          <td><span class="badge ${info.badgeClass}">${info.badgeText}</span></td>
          <td>${tempoTxt}</td>
          <td class="mono">${formatarHora(l.criado_em)}</td>
          <td>
            ${
              l.telefone_cliente
                ? `<button type="button" class="btn btn-ghost btn-sm" data-action="ver-chat" data-id="${l.id}">💬 Chat</button>`
                : '-'
            }
          </td>
        </tr>
      `;
    })
    .join('');
}

function renderizarEquipe(vendedoras, lojas, isAdmin) {
  const tbody = document.getElementById('tbodyEquipe');
  if (!vendedoras || vendedoras.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty-state">Nenhuma vendedora cadastrada.</td></tr>';
    return;
  }

  tbody.innerHTML = vendedoras
    .map(v => {
      const colunaLoja = isAdmin
        ? `<select class="select-inline" data-action="mudar-loja-vend" data-id="${v.id}">
            ${lojas
              .map(
                l =>
                  `<option value="${l.id}" ${String(l.id) === String(v.loja_id) ? 'selected' : ''}>${escapeHtml(
                    l.nome
                  )}</option>`
              )
              .join('')}
           </select>`
        : `<span class="badge badge-blue">${escapeHtml(v.loja_nome)}</span>`;

      return `
        <tr>
          <td><strong>${escapeHtml(v.nome)}</strong></td>
          <td>${colunaLoja}</td>
          <td class="mono">${escapeHtml(v.telefone)}</td>
          <td class="mono" style="color:var(--text-secondary)">${escapeHtml(v.instancia_evolution)}</td>
          <td>
            <span class="badge ${v.conectado ? 'badge-green' : 'badge-red'}">
              ${v.conectado ? '🟢 Conectado' : '🔴 Desconectado'}
            </span>
          </td>
          <td>
            <span class="badge ${v.ativa ? 'badge-blue' : 'badge-gray'}">
              ${v.ativa ? 'Ativa na Roleta' : 'Pausada'}
            </span>
          </td>
          <td><strong>${v.total_leads}</strong></td>
          <td>
            <div class="actions-cell">
              ${
                isAdmin
                  ? `<button type="button" class="btn btn-primary btn-sm" data-action="qr" data-instancia="${escapeHtml(
                      v.instancia_evolution
                    )}" data-nome="${escapeHtml(v.nome)}">📱 QR Code</button>`
                  : ''
              }
              <button type="button" class="btn btn-ghost btn-sm" data-action="toggle-vend" data-id="${v.id}" data-ativa="${
        v.ativa ? '1' : '0'
      }">${v.ativa ? 'Pausar' : 'Ativar'}</button>
              ${
                isAdmin
                  ? `<button type="button" class="btn btn-ghost btn-sm" data-action="editar-vend" data-id="${v.id}" data-nome="${escapeHtml(
                      v.nome
                    )}" data-telefone="${escapeHtml(v.telefone)}" data-loja="${v.loja_id || ''}">✏️</button>
                     <button type="button" class="btn btn-danger-outline btn-sm" data-action="deletar-vend" data-id="${v.id}" data-nome="${escapeHtml(
                      v.nome
                    )}">🗑️</button>`
                  : ''
              }
            </div>
          </td>
        </tr>
      `;
    })
    .join('');
}

function renderizarLojas(lojas, vendedoras) {
  const tbody = document.getElementById('tbodyLojas');
  if (!lojas || lojas.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-state">Nenhuma loja cadastrada.</td></tr>';
    return;
  }

  tbody.innerHTML = lojas
    .map(l => {
      const qtdVend = vendedoras.filter(v => String(v.loja_id) === String(l.id)).length;
      return `
        <tr>
          <td class="mono">#${l.id}</td>
          <td><strong>${escapeHtml(l.nome)}</strong></td>
          <td><span class="badge badge-blue">${qtdVend} vendedora(s)</span></td>
          <td class="mono">${escapeHtml(formatarTelefone(l.telefone_gerente))}</td>
          <td>
            <div class="actions-cell">
              <button type="button" class="btn btn-ghost btn-sm" data-action="editar-whats-loja" data-id="${l.id}" data-nome="${escapeHtml(l.nome)}" data-telefone="${escapeHtml(l.telefone_gerente || '')}">📱 WhatsApp</button>
              <button type="button" class="btn btn-ghost btn-sm" data-action="renomear-loja" data-id="${l.id}" data-nome="${escapeHtml(
        l.nome
      )}">✏️ Renomear</button>
              <button type="button" class="btn btn-danger-outline btn-sm" data-action="deletar-loja" data-id="${l.id}" data-nome="${escapeHtml(
        l.nome
      )}">🗑️</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');
}

function renderizarUsuarios(usuarios) {
  const tbody = document.getElementById('tbodyUsuarios');
  if (!usuarios || usuarios.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-state">Nenhum usuário encontrado.</td></tr>';
    return;
  }

  tbody.innerHTML = usuarios
    .map(u => {
      const isAdm = u.perfil === 'admin';
      const unidade = isAdm ? '<span style="color:var(--text-muted)">Todas as lojas</span>' : `<span class="badge badge-blue">${escapeHtml(u.lojas?.nome || 'Sem loja')}</span>`;

      return `
        <tr>
          <td><strong>${escapeHtml(u.nome)}</strong></td>
          <td class="mono">${escapeHtml(u.usuario)}</td>
          <td>
            <span class="badge ${isAdm ? 'badge-purple' : 'badge-orange'}">
              ${isAdm ? '👑 Admin' : '🏪 Gerente'}
            </span>
          </td>
          <td>${unidade}</td>
          <td>
            <span class="badge ${u.ativo ? 'badge-green' : 'badge-red'}">
              ${u.ativo ? '🟢 Ativo' : '🔴 Bloqueado'}
            </span>
          </td>
          <td>
            <div class="actions-cell">
              <button type="button" class="btn btn-ghost btn-sm" data-action="editar-user"
                data-id="${u.id}" data-nome="${escapeHtml(u.nome)}" data-usuario="${escapeHtml(u.usuario)}"
                data-perfil="${u.perfil}" data-loja="${u.loja_id || ''}">✏️</button>
              <button type="button" class="btn btn-ghost btn-sm" data-action="toggle-user"
                data-id="${u.id}" data-ativo="${u.ativo ? '1' : '0'}">${u.ativo ? 'Bloquear' : 'Ativar'}</button>
              <button type="button" class="btn btn-danger-outline btn-sm" data-action="deletar-user"
                data-id="${u.id}" data-nome="${escapeHtml(u.nome)}">🗑️</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');
}

function renderizarIgnorados(ignorados) {
  const tbody = document.getElementById('tbodyIgnorados');
  if (!ignorados || ignorados.length === 0) {
    tbody.innerHTML = '<tr><td colspan="3" class="empty-state">Nenhum contato interno ignorado cadastrado.</td></tr>';
    return;
  }

  tbody.innerHTML = ignorados
    .map(ig => {
      return `
        <tr>
          <td class="mono">${escapeHtml(ig.telefone)}</td>
          <td>${escapeHtml(ig.descricao || '-')}</td>
          <td>
            <button type="button" class="btn btn-danger-outline btn-sm" data-action="remover-ignorado" data-id="${
              ig.id
            }">Remover</button>
          </td>
        </tr>
      `;
    })
    .join('');
}

// ==========================================================
// MODAIS (QR CODE & CHAT)
// ==========================================================
async function abrirModalQr(instancia, nome) {
  state.qrInstanciaAtual = instancia;
  document.getElementById('qrTitulo').textContent = `Conectar: ${nome}`;
  const box = document.getElementById('qrConteudo');
  box.innerHTML = '<p>Gerando QR Code...</p>';
  document.getElementById('modalQr').classList.remove('hidden');

  try {
    const res = await fetch(`/api/qrcode/${encodeURIComponent(instancia)}`);
    const data = await res.json();
    if (data.base64) {
      box.innerHTML = `<img src="${data.base64}" alt="QR Code WhatsApp" />`;
    } else if (data.instance?.state === 'open') {
      box.innerHTML = '<p style="color:#34d399;font-weight:600">✅ Este WhatsApp já está conectado!</p>';
    } else {
      box.innerHTML = '<p style="color:#fb923c">Aguardando QR Code... Clique em "Gerar Novo QR" em 3 segundos.</p>';
    }
  } catch {
    box.innerHTML = '<p style="color:#fb7185">Erro ao comunicar com a Evolution API.</p>';
  }
}

async function abrirModalChat(leadId) {
  if (!state.raw) return;
  const lead = state.raw.leads.find(l => String(l.id) === String(leadId));
  if (!lead) return;

  state.chatLeadAtual = lead;
  document.getElementById('chatTitulo').textContent = `Cliente: ${lead.telefone_cliente || 'Desconhecido'}`;
  document.getElementById('chatSubtitulo').textContent = `Vendedora: ${
    lead.vendedoras?.nome || '-'
  } • Unidade: ${nomeLojaPorId(lead.vendedoras?.loja_id)} • Origem: ${lead.origem}`;

  const body = document.getElementById('chatMensagens');
  body.innerHTML = '<div class="chat-empty">Carregando histórico da conversa...</div>';
  document.getElementById('modalChat').classList.remove('hidden');

  try {
    const res = await fetch(`/api/leads/${lead.id}/mensagens`);
    const msgs = await res.json();
    if (!msgs || msgs.length === 0) {
      body.innerHTML = '<div class="chat-empty">Nenhuma mensagem detalhada salva para este atendimento ainda.</div>';
      return;
    }
    body.innerHTML = msgs
      .map(m => {
        const cls = m.remetente === 'vendedora' ? 'vendedora' : 'cliente';
        const autor = m.remetente === 'vendedora' ? lead.vendedoras?.nome || 'Vendedora' : 'Cliente';
        return `
          <div class="chat-msg ${cls}">
            <div>${escapeHtml(m.conteudo)}</div>
            <span class="chat-meta">${escapeHtml(autor)} • ${formatarHora(m.criado_em)}</span>
          </div>
        `;
      })
      .join('');
    body.scrollTop = body.scrollHeight;
  } catch {
    body.innerHTML = '<div class="chat-empty">Erro ao carregar mensagens.</div>';
  }
}

function fecharModal(id) {
  document.getElementById(id).classList.add('hidden');
  if (id === 'modalQr') {
    state.qrInstanciaAtual = null;
    carregarDashboard();
  }
}

// ==========================================================
// GERADOR DE LINKS & EXPORTAÇÃO CSV
// ==========================================================
function atualizarPreviewLink() {
  const base = (document.getElementById('linkBase').value || window.location.origin).replace(/\/+$/, '');
  const loja = document.getElementById('linkLoja').value;
  const origem = document.getElementById('linkOrigem').value.trim();
  const msg = document.getElementById('linkMsg').value.trim();

  const params = new URLSearchParams();
  if (loja) params.set('loja', loja);
  if (origem) params.set('origem', origem);
  if (msg) params.set('msg', msg);

  const query = params.toString();
  document.getElementById('linkGeradoPreview').textContent = `${base}/roleta${query ? '?' + query : ''}`;
}

function exportarCsv() {
  if (!state.raw) return;
  const filtros = obterFiltrosAtivos();
  const filtrados = filtrarLista(state.raw.leads, { ...filtros, nivel: 'todos' });

  if (filtrados.length === 0) {
    showToast('Não há dados filtrados para exportar.', 'info');
    return;
  }

  const cabecalho = ['ID', 'Unidade', 'Vendedora', 'Cliente', 'Origem', 'Status', 'Ultima Mensagem', 'Criado Em', 'Respondido Em'];
  const linhas = filtrados.map(l => [
    l.id,
    `"${nomeLojaPorId(l.vendedoras?.loja_id).replace(/"/g, '""')}"`,
    `"${(l.vendedoras?.nome || '').replace(/"/g, '""')}"`,
    l.telefone_cliente || '',
    l.origem || '',
    l.status || '',
    `"${(l.ultima_mensagem || '').replace(/"/g, '""')}"`,
    l.criado_em ? new Date(l.criado_em).toLocaleString('pt-BR') : '',
    l.respondido_em ? new Date(l.respondido_em).toLocaleString('pt-BR') : ''
  ]);

  const conteudo = '\uFEFF' + [cabecalho.join(';'), ...linhas.map(r => r.join(';'))].join('\n');
  const blob = new Blob([conteudo], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `crm-qbonita-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('📥 Arquivo CSV exportado com sucesso!', 'success');
}

// ==========================================================
// EVENTOS E INICIALIZAÇÃO
// ==========================================================
document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('linkBase').value = window.location.origin;
  atualizarPreviewLink();

  // Navegação por abas
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');
      if (btn.dataset.tab === 'relatorio-ia') carregarHistoricoRelatorios();
    });
  });

  document.getElementById('btnGerarRelatorioIA').addEventListener('click', async e => {
    const botao = e.currentTarget;
    const textoOriginal = botao.textContent;
    botao.disabled = true;
    botao.textContent = '⏳ Analisando conversas...';
    const resultado = document.getElementById('iaRelatorioResultado');
    resultado.classList.add('empty-state');
    resultado.textContent = '⏳ Analisando conversas...';

    try {
      const lojaSelecionada = document.getElementById('iaFiltroLoja').value;
      const res = await fetch('/api/relatorios-ia/gerar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          loja_id: lojaSelecionada || null,
          dias: Number(document.getElementById('iaFiltroDias').value)
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Não foi possível gerar o relatório.');

      state.historicoRelatorios = [
        data,
        ...state.historicoRelatorios.filter(relatorio => String(relatorio.id) !== String(data.id))
      ].slice(0, 15);
      state.historicoRelatoriosCarregado = true;
      exibirRelatorioIA(data);
      showToast('✨ Diagnóstico gerado e salvo!', 'success');
    } catch (err) {
      resultado.classList.add('empty-state');
      resultado.textContent = err.message;
      showToast(`Erro: ${err.message}`, 'error');
    } finally {
      botao.disabled = false;
      botao.textContent = textoOriginal;
    }
  });

  document.getElementById('btnEnviarRelatorioAdmin').addEventListener('click', () => {
    enviarRelatorioIA(false);
  });
  document.getElementById('btnEnviarRelatorioGerente').addEventListener('click', () => {
    enviarRelatorioIA(true);
  });

  // Cards de KPI clicáveis
  document.querySelectorAll('.kpi-card[data-quick-filter]').forEach(card => {
    card.addEventListener('click', () => {
      const selNivel = document.getElementById('filtroNivel');
      const alvo = card.dataset.quickFilter;
      selNivel.value = selNivel.value === alvo ? 'pendentes' : alvo;
      renderizarTudo();
    });
  });

  // Filtros
  document.getElementById('filtroPeriodo').addEventListener('change', carregarDashboard);
  document.getElementById('filtroLoja').addEventListener('change', () => {
    if (state.raw) preencherSelectsDinamicos(state.raw);
    renderizarTudo();
  });
  document.getElementById('filtroVendedora').addEventListener('change', renderizarTudo);
  document.getElementById('filtroNivel').addEventListener('change', renderizarTudo);
  document.getElementById('filtroOrigem').addEventListener('change', renderizarTudo);
  document.getElementById('filtroBusca').addEventListener('input', renderizarTudo);

  document.getElementById('btnLimparFiltros').addEventListener('click', () => {
    document.getElementById('filtroLoja').value = 'todas';
    document.getElementById('filtroVendedora').value = 'todas';
    document.getElementById('filtroNivel').value = 'pendentes';
    document.getElementById('filtroOrigem').value = 'todas';
    document.getElementById('filtroBusca').value = '';
    if (state.raw) preencherSelectsDinamicos(state.raw);
    renderizarTudo();
  });

  // Topbar ações
  document.getElementById('btnAtualizar').addEventListener('click', () => {
    carregarDashboard();
    showToast('Dados atualizados!', 'info');
  });

  document.getElementById('btnExportarCsv').addEventListener('click', exportarCsv);

  document.getElementById('btnSom').addEventListener('click', e => {
    state.somAtivo = !state.somAtivo;
    e.currentTarget.textContent = state.somAtivo ? '🔔 Som: ON' : '🔇 Som: OFF';
    if (state.somAtivo) {
      tocarAlertaSonoro();
      showToast('Alerta sonoro ativado.', 'info');
    }
  });

  document.getElementById('btnLogout').addEventListener('click', async () => {
    await fetch('/api/logout', { method: 'POST' });
    window.location.href = '/login';
  });

  // Nova Vendedora
  document.getElementById('formNovaVendedora').addEventListener('submit', async e => {
    e.preventDefault();
    const nome = document.getElementById('inputVendNome').value;
    const telefone = document.getElementById('inputVendTelefone').value;
    const loja_id = document.getElementById('inputVendLoja').value;
    const btn = e.currentTarget.querySelector('button[type="submit"]');
    btn.disabled = true;
    btn.textContent = 'Criando instância...';

    try {
      const res = await fetch('/api/vendedoras', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nome, telefone, loja_id })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao cadastrar');

      document.getElementById('inputVendNome').value = '';
      document.getElementById('inputVendTelefone').value = '';
      showToast(`✅ ${data.nome} cadastrada! Escaneie o QR Code.`, 'success');
      await carregarDashboard();
      abrirModalQr(data.instancia_evolution, data.nome);
    } catch (err) {
      showToast(`Erro: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '+ Adicionar & Criar Instância';
    }
  });

  // Editar Vendedora
  document.getElementById('formEditarVendedora').addEventListener('submit', async e => {
    e.preventDefault();
    const id = document.getElementById('editVendId').value;
    const nome = document.getElementById('editVendNome').value;
    const telefone = document.getElementById('editVendTelefone').value;
    const loja_id = document.getElementById('editVendLoja').value;

    await fetch(`/api/vendedoras/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nome, telefone, loja_id })
    });

    fecharModal('modalEditarVend');
    showToast('✅ Vendedora atualizada!', 'success');
    carregarDashboard();
  });

  // Zerar Roleta
  document.getElementById('btnZerarRoleta').addEventListener('click', async () => {
    if (!confirm('Zerar o contador de leads do link de todas as vendedoras?')) return;
    await fetch('/api/vendedoras/zerar-roleta', { method: 'POST' });
    showToast('🔄 Contadores da roleta zerados!', 'success');
    carregarDashboard();
  });

  // Nova Loja
  document.getElementById('formNovaLoja').addEventListener('submit', async e => {
    e.preventDefault();
    const nome = document.getElementById('inputLojaNome').value;
    const res = await fetch('/api/lojas', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nome })
    });
    if (res.ok) {
      document.getElementById('inputLojaNome').value = '';
      showToast('🏪 Unidade criada!', 'success');
      carregarDashboard();
    }
  });

  // Alterna campo de loja conforme perfil no cadastro/edição de usuário
  document.getElementById('inputUserPerfil').addEventListener('change', e => {
    document.getElementById('wrapUserLoja').classList.toggle('hidden', e.target.value === 'admin');
  });

  document.getElementById('editUserPerfil').addEventListener('change', e => {
    document.getElementById('wrapEditUserLoja').classList.toggle('hidden', e.target.value === 'admin');
  });

  // Novo Usuário / Gerente
  document.getElementById('formNovoUsuario').addEventListener('submit', async e => {
    e.preventDefault();
    const nome = document.getElementById('inputUserNome').value;
    const usuario = document.getElementById('inputUserLogin').value;
    const senha = document.getElementById('inputUserSenha').value;
    const perfil = document.getElementById('inputUserPerfil').value;
    const loja_id = perfil === 'gerente' ? document.getElementById('inputUserLoja').value : null;

    const res = await fetch('/api/usuarios', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nome, usuario, senha, perfil, loja_id })
    });
    const data = await res.json();
    if (!res.ok) {
      showToast(`Erro: ${data.error}`, 'error');
      return;
    }

    document.getElementById('inputUserNome').value = '';
    document.getElementById('inputUserLogin').value = '';
    document.getElementById('inputUserSenha').value = '';
    showToast('🔐 Acesso criado com sucesso!', 'success');
    carregarDashboard();
  });

  // Editar Usuário / Gerente
  document.getElementById('formEditarUsuario').addEventListener('submit', async e => {
    e.preventDefault();
    const id = document.getElementById('editUserId').value;
    const nome = document.getElementById('editUserNome').value;
    const usuario = document.getElementById('editUserLogin').value;
    const senha = document.getElementById('editUserSenha').value;
    const perfil = document.getElementById('editUserPerfil').value;
    const loja_id = perfil === 'gerente' ? document.getElementById('editUserLoja').value : null;

    const res = await fetch(`/api/usuarios/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nome, usuario, senha, perfil, loja_id })
    });
    const data = await res.json();
    if (!res.ok) {
      showToast(`Erro: ${data.error}`, 'error');
      return;
    }

    fecharModal('modalEditarUser');
    showToast('✅ Acesso atualizado!', 'success');
    carregarDashboard();
  });

  // Novo Ignorado
  document.getElementById('formNovoIgnorado').addEventListener('submit', async e => {
    e.preventDefault();
    const telefone = document.getElementById('inputIgnTelefone').value;
    const descricao = document.getElementById('inputIgnDesc').value;

    await fetch('/api/ignorados', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ telefone, descricao })
    });

    document.getElementById('inputIgnTelefone').value = '';
    document.getElementById('inputIgnDesc').value = '';
    showToast('🛡️ Contato adicionado aos ignorados.', 'success');
    carregarDashboard();
  });

  // Configurações
  document.getElementById('formConfig').addEventListener('submit', async e => {
    e.preventDefault();
    const tempo_atencao_min = Number(document.getElementById('cfgAtencao').value);
    const tempo_critico_min = Number(document.getElementById('cfgCritico').value);
    const mensagem_roleta = document.getElementById('cfgMensagem').value;
    const horario_abertura = document.getElementById('cfgAbertura').value;
    const horario_fechamento = document.getElementById('cfgFechamento').value;
    const dias_funcionamento = [...document.querySelectorAll('input[name="cfgDia"]:checked')]
      .map(input => Number(input.value));
    const alerta_ativo = document.getElementById('cfgAlertaAtivo').checked;
    const alerta_telefone_admin = document.getElementById('cfgAlertaAdmin').value;

    await fetch('/api/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tempo_atencao_min,
        tempo_critico_min,
        mensagem_roleta,
        horario_abertura,
        horario_fechamento,
        dias_funcionamento,
        alerta_ativo,
        alerta_instancia: 'qbonita_alertas',
        alerta_telefone_admin
      })
    });

    showToast('💾 Configurações salvas!', 'success');
    carregarDashboard();
  });

  document.getElementById('btnTestarAlerta').addEventListener('click', async () => {
    try {
      const res = await fetch('/api/alertas/testar', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Não foi possível enviar o teste.');
      showToast('✅ Mensagem de teste enviada!', 'success');
    } catch (err) {
      showToast(`Erro: ${err.message}`, 'error');
    }
  });

  document.getElementById('btnConectarAlerta').addEventListener('click', async () => {
    try {
      const res = await fetch('/api/alertas/conectar', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Não foi possível criar a instância de alertas.');
      await abrirModalQr('qbonita_alertas', 'Disparador de Alertas');
    } catch (err) {
      showToast(`Erro: ${err.message}`, 'error');
    }
  });

  // Gerador de Links
  ['linkBase', 'linkLoja', 'linkOrigem', 'linkMsg'].forEach(id => {
    document.getElementById(id).addEventListener('input', atualizarPreviewLink);
    document.getElementById(id).addEventListener('change', atualizarPreviewLink);
  });

  document.getElementById('btnCopiarLink').addEventListener('click', async () => {
    const url = document.getElementById('linkGeradoPreview').textContent;
    await navigator.clipboard.writeText(url);
    showToast('📋 Link copiado!', 'success');
  });

  // Modal Chat ações
  document.getElementById('btnChatResolver').addEventListener('click', async () => {
    if (!state.chatLeadAtual) return;
    await fetch(`/api/leads/${state.chatLeadAtual.id}/resolver`, { method: 'POST' });
    fecharModal('modalChat');
    showToast('✅ Alerta encerrado!', 'success');
    carregarDashboard();
  });

  document.getElementById('btnChatIgnorar').addEventListener('click', async () => {
    const tel = state.chatLeadAtual?.telefone_cliente;
    if (!tel) return;
    await fetch('/api/ignorados', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ telefone: tel, descricao: 'Ignorado pelo Chat' })
    });
    fecharModal('modalChat');
    showToast('🚫 Contato ignorado.', 'success');
    carregarDashboard();
  });

  document.getElementById('btnRecarregarQr').addEventListener('click', () => {
    if (state.qrInstanciaAtual) {
      const titulo = document.getElementById('qrTitulo').textContent.replace('Conectar: ', '');
      abrirModalQr(state.qrInstanciaAtual, titulo);
    }
  });

  // Fechar modais
  document.querySelectorAll('[data-close-modal]').forEach(btn => {
    btn.addEventListener('click', () => fecharModal(btn.dataset.closeModal));
  });

  document.querySelectorAll('.modal-overlay').forEach(overlay => {
    overlay.addEventListener('click', e => {
      if (e.target === overlay) fecharModal(overlay.id);
    });
  });

  // Troca rápida de loja na tabela Equipe
  document.body.addEventListener('change', async e => {
    const alvo = e.target.closest('[data-action="mudar-loja-vend"]');
    if (!alvo) return;
    await fetch(`/api/vendedoras/${alvo.dataset.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loja_id: alvo.value })
    });
    showToast('🏪 Unidade da vendedora atualizada!', 'success');
    carregarDashboard();
  });

  // Delegação de cliques nas tabelas dinâmicas
  document.body.addEventListener('click', async e => {
    const alvo = e.target.closest('[data-action]');
    if (!alvo) return;
    const acao = alvo.dataset.action;

    if (acao === 'ver-chat') {
      abrirModalChat(alvo.dataset.id);
    } else if (acao === 'resolver') {
      await fetch(`/api/leads/${alvo.dataset.id}/resolver`, { method: 'POST' });
      showToast('✅ Alerta dispensado!', 'success');
      carregarDashboard();
    } else if (acao === 'ignorar') {
      await fetch('/api/ignorados', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ telefone: alvo.dataset.telefone, descricao: 'Ignorado pelo Radar' })
      });
      showToast('🚫 Contato ignorado!', 'success');
      carregarDashboard();
    } else if (acao === 'filtrar-vend') {
      const sel = document.getElementById('filtroVendedora');
      sel.value = sel.value === alvo.dataset.id ? 'todas' : alvo.dataset.id;
      renderizarTudo();
    } else if (acao === 'filtrar-loja' && state.raw?.user?.perfil === 'admin') {
      const sel = document.getElementById('filtroLoja');
      sel.value = sel.value === alvo.dataset.id ? 'todas' : alvo.dataset.id;
      preencherSelectsDinamicos(state.raw);
      renderizarTudo();
    } else if (acao === 'abrir-relatorio-ia' && state.raw?.user?.perfil === 'admin') {
      const relatorio = state.historicoRelatorios.find(
        item => String(item.id) === String(alvo.dataset.id)
      );
      if (relatorio) exibirRelatorioIA(relatorio);
    } else if (acao === 'qr') {
      abrirModalQr(alvo.dataset.instancia, alvo.dataset.nome);
    } else if (acao === 'toggle-vend') {
      const novaAtiva = alvo.dataset.ativa !== '1';
      await fetch(`/api/vendedoras/${alvo.dataset.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ativa: novaAtiva })
      });
      showToast(novaAtiva ? '🟢 Vendedora ativada!' : '⏸️ Vendedora pausada!', 'info');
      carregarDashboard();
    } else if (acao === 'editar-vend') {
      document.getElementById('editVendId').value = alvo.dataset.id;
      document.getElementById('editVendNome').value = alvo.dataset.nome;
      document.getElementById('editVendTelefone').value = alvo.dataset.telefone;
      document.getElementById('editVendLoja').value = alvo.dataset.loja;
      document.getElementById('modalEditarVend').classList.remove('hidden');
    } else if (acao === 'deletar-vend') {
      if (!confirm(`Remover ${alvo.dataset.nome} e apagar a instância dela na Evolution API?`)) return;
      await fetch(`/api/vendedoras/${alvo.dataset.id}`, { method: 'DELETE' });
      showToast('🗑️ Vendedora removida.', 'info');
      carregarDashboard();
    } else if (acao === 'renomear-loja') {
      const novoNome = prompt('Novo nome para a unidade:', alvo.dataset.nome);
      if (!novoNome || !novoNome.trim()) return;
      await fetch(`/api/lojas/${alvo.dataset.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nome: novoNome.trim() })
      });
      showToast('🏪 Unidade renomeada!', 'success');
      carregarDashboard();
    } else if (acao === 'editar-whats-loja') {
      const telefone = prompt(
        `WhatsApp do gerente de ${alvo.dataset.nome} (55 + DDD + número; vazio para remover):`,
        alvo.dataset.telefone
      );
      if (telefone === null) return;
      const res = await fetch(`/api/lojas/${alvo.dataset.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ telefone_gerente: telefone })
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(`Erro: ${data.error || 'Não foi possível salvar o telefone.'}`, 'error');
        return;
      }
      showToast('📱 WhatsApp do gerente atualizado!', 'success');
      carregarDashboard();
    } else if (acao === 'deletar-loja') {
      if (!confirm(`Excluir a unidade "${alvo.dataset.nome}"? As vendedoras dela ficarão sem loja até você vincular outra.`)) return;
      await fetch(`/api/lojas/${alvo.dataset.id}`, { method: 'DELETE' });
      showToast('🗑️ Unidade removida.', 'info');
      carregarDashboard();
    } else if (acao === 'editar-user') {
      document.getElementById('editUserId').value = alvo.dataset.id;
      document.getElementById('editUserNome').value = alvo.dataset.nome;
      document.getElementById('editUserLogin').value = alvo.dataset.usuario;
      document.getElementById('editUserSenha').value = '';
      document.getElementById('editUserPerfil').value = alvo.dataset.perfil;
      document.getElementById('editUserLoja').value = alvo.dataset.loja || '';
      document.getElementById('wrapEditUserLoja').classList.toggle('hidden', alvo.dataset.perfil === 'admin');
      document.getElementById('modalEditarUser').classList.remove('hidden');
    } else if (acao === 'toggle-user') {
      const novoAtivo = alvo.dataset.ativo !== '1';
      await fetch(`/api/usuarios/${alvo.dataset.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ativo: novoAtivo })
      });
      showToast(novoAtivo ? '🟢 Acesso ativado!' : '🔴 Acesso bloqueado!', 'info');
      carregarDashboard();
    } else if (acao === 'deletar-user') {
      if (!confirm(`Excluir o usuário "${alvo.dataset.nome}"?`)) return;
      const res = await fetch(`/api/usuarios/${alvo.dataset.id}`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok) {
        showToast(`Erro: ${data.error}`, 'error');
        return;
      }
      showToast('🗑️ Usuário removido.', 'info');
      carregarDashboard();
    } else if (acao === 'remover-ignorado') {
      await fetch(`/api/ignorados/${alvo.dataset.id}`, { method: 'DELETE' });
      showToast('Contato removido da lista de ignorados.', 'info');
      carregarDashboard();
    }
  });

 // Inicialização com economia de tráfego (pausa aba oculta, exceto com alerta sonoro ativo)
  carregarDashboard();

  setInterval(() => {
    if (document.visibilityState === 'visible' || state.somAtivo) {
      carregarDashboard();
    }
  }, 15000);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      carregarDashboard();
    }
  });
});