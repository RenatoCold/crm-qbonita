require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

const EVOLUTION_URL = process.env.EVOLUTION_URL || 'http://localhost:8080';
const EVOLUTION_API_KEY = process.env.EVOLUTION_API_KEY || 'qbonita_senha_secreta_123';
const INSTANCIA_ALERTAS = 'qbonita_alertas';
const SESSION_SECRET =
  process.env.SESSION_SECRET || process.env.SUPABASE_SERVICE_KEY || 'qbonita_sessao_secreta_2026';
const COOKIE_NAME = 'qbonita_session';

// Trava anti-duplicidade para rajadas de mensagens no mesmo segundo
const locksWebhook = new Set();

// ==========================================================
// CRIPTOGRAFIA E SESSÃO (Nativo do Node.js)
// ==========================================================
function hashSenha(senha) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(senha), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verificarSenha(senha, armazenado) {
  if (!armazenado || !armazenado.includes(':')) return false;
  const [salt, hashOriginal] = armazenado.split(':');
  const hashTeste = crypto.scryptSync(String(senha), salt, 64).toString('hex');
  const bufA = Buffer.from(hashOriginal, 'hex');
  const bufB = Buffer.from(hashTeste, 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function criarTokenSessao(userId) {
  const payload = Buffer.from(
    JSON.stringify({ id: userId, exp: Date.now() + 7 * 24 * 60 * 60 * 1000 })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function validarTokenSessao(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  if (sig !== expectedSig) return null;
  try {
    const dados = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!dados.exp || Date.now() > dados.exp) return null;
    return dados;
  } catch {
    return null;
  }
}

function getCookie(req, nome) {
  const raw = req.headers.cookie || '';
  for (const parte of raw.split(';')) {
    const idx = parte.indexOf('=');
    if (idx === -1) continue;
    if (parte.slice(0, idx).trim() === nome) {
      return decodeURIComponent(parte.slice(idx + 1).trim());
    }
  }
  return null;
}

async function obterUsuarioLogado(req) {
  const token = getCookie(req, COOKIE_NAME);
  const sessao = validarTokenSessao(token);
  if (!sessao) return null;

  const { data: user } = await supabase
    .from('usuarios')
    .select('id, nome, usuario, perfil, loja_id, ativo, lojas(nome)')
    .eq('id', sessao.id)
    .maybeSingle();

  if (!user || !user.ativo) return null;
  return {
    id: user.id,
    nome: user.nome,
    usuario: user.usuario,
    perfil: user.perfil,
    loja_id: user.loja_id,
    loja_nome: user.lojas?.nome || null
  };
}

// Middlewares de proteção
async function requireAuthPage(req, res, next) {
  const user = await obterUsuarioLogado(req);
  if (!user) return res.redirect('/login');
  req.user = user;
  next();
}

async function requireAuthApi(req, res, next) {
  const user = await obterUsuarioLogado(req);
  if (!user) return res.status(401).json({ error: 'Sessão expirada. Faça login novamente.' });
  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  if (req.user?.perfil !== 'admin') {
    return res.status(403).json({ error: 'Acesso permitido apenas para administradores.' });
  }
  next();
}

// Cria um admin padrão automaticamente na primeira execução se não existir nenhum
async function garantirAdminInicial() {
  try {
    const { data: admins } = await supabase
      .from('usuarios')
      .select('id')
      .eq('perfil', 'admin')
      .limit(1);

    if (!admins || admins.length === 0) {
      const userPadrao = process.env.ADMIN_USER || 'admin';
      const senhaPadrao = process.env.ADMIN_PASS || 'qbonita123';
      await supabase.from('usuarios').insert({
        nome: 'Administrador',
        usuario: userPadrao.toLowerCase(),
        senha_hash: hashSenha(senhaPadrao),
        perfil: 'admin',
        ativo: true
      });
      console.log(`🔑 Admin inicial criado -> Usuário: ${userPadrao} | Senha: ${senhaPadrao}`);
    }
  } catch (err) {
    console.error('Aviso ao verificar admin inicial:', err.message);
  }
}

// ==========================================================
// HELPERS EVOLUTION & SUPABASE
// ==========================================================
async function evoFetch(endpoint, options = {}) {
  try {
    const res = await fetch(`${EVOLUTION_URL}${endpoint}`, {
      ...options,
      signal: AbortSignal.timeout(5000),
      headers: {
        'Content-Type': 'application/json',
        apikey: EVOLUTION_API_KEY,
        ...(options.headers || {})
      }
    });
    const text = await res.text();
    try {
      return { ok: res.ok, status: res.status, data: JSON.parse(text) };
    } catch {
      return { ok: res.ok, status: res.status, data: text };
    }
  } catch (err) {
    return { ok: false, status: 0, data: { error: err.message } };
  }
}

async function enviarWhatsAppAlerta(instancia, telefone, texto) {
  const telefoneLimpo = String(telefone || '').replace(/\D/g, '');
  const instanciaAlerta = instancia || INSTANCIA_ALERTAS;
  if (!telefoneLimpo) return { ok: false };

  return evoFetch(`/message/sendText/${encodeURIComponent(instanciaAlerta)}`, {
    method: 'POST',
    body: JSON.stringify({ number: telefoneLimpo, text: texto })
  });
}

async function getConfig() {
  const { data } = await supabase
    .from('configuracoes')
    .select('*')
    .eq('id', 1)
    .maybeSingle();

  return {
    tempo_atencao_min: data?.tempo_atencao_min || Number(process.env.TEMPO_VACUO_MINUTOS || 10),
    tempo_critico_min: data?.tempo_critico_min || 20,
    horario_abertura: data?.horario_abertura || '08:30',
    horario_fechamento: data?.horario_fechamento || '17:00',
    dias_funcionamento: data?.dias_funcionamento || [1, 2, 3, 4, 5, 6],
    alerta_ativo: Boolean(data?.alerta_ativo ?? false),
    alerta_instancia: INSTANCIA_ALERTAS,
    alerta_telefone_admin: data?.alerta_telefone_admin || '',
    mensagem_roleta:
      data?.mensagem_roleta || 'Oi! Vim pelo Instagram da Qbonita e gostaria de informações 💕'
  };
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

function extrairTextoMensagem(msgData) {
  const m = msgData?.message;
  if (!m) return '[Mensagem sem texto]';
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage) return m.imageMessage.caption ? `📷 ${m.imageMessage.caption}` : '📷 [Imagem]';
  if (m.videoMessage) return m.videoMessage.caption ? `🎥 ${m.videoMessage.caption}` : '🎥 [Vídeo]';
  if (m.audioMessage) return '🎤 [Áudio]';
  if (m.documentMessage) return `📄 [Documento: ${m.documentMessage.fileName || 'arquivo'}]`;
  if (m.stickerMessage) return '🎭 [Figurinha]';
  return '[Mídia / Outro]';
}

// ==========================================================
// ARQUIVOS ESTÁTICOS & PÁGINAS DE LOGIN / PAINEL
// ==========================================================
// CSS liberado para estilizar também a tela de login
app.use('/css', express.static(path.join(__dirname, 'public', 'css')));
// JS do painel protegido por login
app.use('/js', requireAuthPage, express.static(path.join(__dirname, 'public', 'js')));

app.get('/login', async (req, res) => {
  const user = await obterUsuarioLogado(req);
  if (user) return res.redirect('/painel');
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.get(['/', '/painel'], requireAuthPage, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ==========================================================
// ROTAS DE AUTENTICAÇÃO (/api/login e /api/logout)
// ==========================================================
app.post('/api/login', async (req, res) => {
  try {
    const usuario = (req.body.usuario || '').trim().toLowerCase();
    const senha = req.body.senha || '';

    if (!usuario || !senha) {
      return res.status(400).json({ error: 'Preencha usuário e senha.' });
    }

    const { data: user } = await supabase
      .from('usuarios')
      .select('id, nome, usuario, senha_hash, perfil, loja_id, ativo')
      .eq('usuario', usuario)
      .maybeSingle();

    if (!user || !verificarSenha(senha, user.senha_hash)) {
      return res.status(401).json({ error: 'Usuário ou senha inválidos.' });
    }

    if (!user.ativo) {
      return res.status(403).json({ error: 'Este acesso está desativado. Fale com o administrador.' });
    }

    const token = criarTokenSessao(user.id);
    res.setHeader(
      'Set-Cookie',
      `${COOKIE_NAME}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${7 * 24 * 60 * 60}`
    );

    res.json({ ok: true });
  } catch (err) {
    console.error('Erro no login:', err);
    res.status(500).json({ error: 'Erro interno ao autenticar.' });
  }
});

app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
  res.json({ ok: true });
});

// ==========================================================
// 1. ROTA DA ROLETA (Pública — pula vendedora com WhatsApp offline)
// ==========================================================
app.get('/roleta', async (req, res) => {
  try {
    const origem = (req.query.origem || 'instagram').toString().trim();
    const lojaFiltro = req.query.loja ? Number(req.query.loja) : null;
    const config = await getConfig();
    const textoPersonalizado = (req.query.msg || config.mensagem_roleta).toString();

    let query = supabase
      .from('vendedoras')
      .select('*')
      .eq('ativa', true)
      .order('total_leads', { ascending: true })
      .order('id', { ascending: true });

    if (lojaFiltro) {
      query = query.eq('loja_id', lojaFiltro);
    }

    const { data: candidatas, error } = await query;

    if (error || !candidatas || candidatas.length === 0) {
      return res.status(500).send('Nenhuma vendedora ativa encontrada no momento.');
    }

    // Verifica na Evolution API quais instâncias estão realmente conectadas
    let vendedora = candidatas[0];
    const evoResp = await evoFetch('/instance/fetchInstances');
    if (evoResp.ok && Array.isArray(evoResp.data)) {
      const onlineSet = new Set();
      for (const item of evoResp.data) {
        const nomeInst = item.name || item.instance?.instanceName;
        const conn = item.connectionStatus || item.instance?.state;
        if (nomeInst && conn === 'open') onlineSet.add(nomeInst);
      }

      const primeiraOnline = candidatas.find(v => onlineSet.has(v.instancia_evolution));
      if (primeiraOnline) {
        vendedora = primeiraOnline;
      }
    }

    await supabase
      .from('vendedoras')
      .update({ total_leads: vendedora.total_leads + 1 })
      .eq('id', vendedora.id);

    await supabase.from('leads').insert({
      vendedora_id: vendedora.id,
      origem,
      status: 'clicou'
    });

    console.log(`[ROLETA] Lead -> ${vendedora.nome} (${origem})`);
    return res.redirect(
      `https://wa.me/${vendedora.telefone}?text=${encodeURIComponent(textoPersonalizado)}`
    );
  } catch (err) {
    console.error('Erro interno na roleta:', err);
    return res.status(500).send('Erro interno ao redirecionar.');
  }
});

// ==========================================================
// 2. WEBHOOK DA EVOLUTION API (Público)
// ==========================================================
app.post('/webhook', async (req, res) => {
  res.sendStatus(200);

  const payload = req.body;
  const evento = (payload.event || '').toLowerCase();
  if (evento !== 'messages.upsert') return;

  const instancia = payload.instance;
  const msgData = payload.data;
  if (!msgData || !msgData.key) return;

  const remoteJid = msgData.key.remoteJid || '';
  const fromMe = Boolean(msgData.key.fromMe);

  if (remoteJid.includes('@g.us') || remoteJid.includes('status@broadcast')) return;

  const telefoneCliente = remoteJid.replace('@s.whatsapp.net', '');
  const textoMensagem = extrairTextoMensagem(msgData);
  const chaveLock = `${instancia}:${telefoneCliente}:${fromMe ? 'out' : 'in'}`;

  if (locksWebhook.has(chaveLock)) return;
  locksWebhook.add(chaveLock);

  try {
    const { data: ignorado } = await supabase
      .from('contatos_ignorados')
      .select('id')
      .eq('telefone', telefoneCliente)
      .maybeSingle();
    if (ignorado) return;

    const { data: outraVendedora } = await supabase
      .from('vendedoras')
      .select('id')
      .eq('telefone', telefoneCliente)
      .maybeSingle();
    if (outraVendedora) return;

    const { data: vendedora } = await supabase
      .from('vendedoras')
      .select('id, nome')
      .eq('instancia_evolution', instancia)
      .single();
    if (!vendedora) return;

    const dozeHorasAtras = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();

    if (!fromMe) {
      let { data: leadAtual } = await supabase
        .from('leads')
        .select('*')
        .eq('vendedora_id', vendedora.id)
        .eq('telefone_cliente', telefoneCliente)
        .gte('criado_em', dozeHorasAtras)
        .order('id', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (leadAtual) {
        await supabase
          .from('leads')
          .update({ ultima_mensagem: textoMensagem.slice(0, 300) })
          .eq('id', leadAtual.id);
      } else {
        const trintaMinAtras = new Date(Date.now() - 30 * 60 * 1000).toISOString();
        const { data: leadClicado } = await supabase
          .from('leads')
          .select('*')
          .eq('vendedora_id', vendedora.id)
          .eq('status', 'clicou')
          .is('telefone_cliente', null)
          .gte('criado_em', trintaMinAtras)
          .order('id', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (leadClicado) {
          const { data: atualizado } = await supabase
            .from('leads')
            .update({
              telefone_cliente: telefoneCliente,
              status: 'aguardando_resposta',
              primeira_msg_cliente_em: new Date().toISOString(),
              ultima_mensagem: textoMensagem.slice(0, 300)
            })
            .eq('id', leadClicado.id)
            .select()
            .single();
          leadAtual = atualizado;
        } else {
          const { data: novoLead } = await supabase
            .from('leads')
            .insert({
              vendedora_id: vendedora.id,
              telefone_cliente: telefoneCliente,
              origem: 'direto_whatsapp',
              status: 'aguardando_resposta',
              primeira_msg_cliente_em: new Date().toISOString(),
              ultima_mensagem: textoMensagem.slice(0, 300)
            })
            .select()
            .single();
          leadAtual = novoLead;
        }
      }

      if (leadAtual) {
        await supabase.from('mensagens').insert({
          lead_id: leadAtual.id,
          vendedora_id: vendedora.id,
          telefone_cliente: telefoneCliente,
          remetente: 'cliente',
          conteudo: textoMensagem
        });
      }
    }

    if (fromMe) {
      const { data: leadRecente } = await supabase
        .from('leads')
        .select('*')
        .eq('vendedora_id', vendedora.id)
        .eq('telefone_cliente', telefoneCliente)
        .gte('criado_em', dozeHorasAtras)
        .order('id', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (leadRecente) {
        if (leadRecente.status === 'aguardando_resposta' || leadRecente.status === 'vacuo') {
          await supabase
            .from('leads')
            .update({
              status: 'respondido',
              respondido_em: new Date().toISOString()
            })
            .eq('id', leadRecente.id);
        }

        await supabase.from('mensagens').insert({
          lead_id: leadRecente.id,
          vendedora_id: vendedora.id,
          telefone_cliente: telefoneCliente,
          remetente: 'vendedora',
          conteudo: textoMensagem
        });
      }
    }
  } catch (err) {
    console.error('Erro no webhook:', err);
  } finally {
    setTimeout(() => locksWebhook.delete(chaveLock), 1500);
  }
});

// ==========================================================
// 3. DETECTOR DE VÁCUO (Roda a cada 1 minuto)
// ==========================================================
setInterval(async () => {
  try {
    const config = await getConfig();
    const agora = Date.now();
    const { data: aguardando } = await supabase
      .from('leads')
      .select('id, primeira_msg_cliente_em, criado_em')
      .eq('status', 'aguardando_resposta');

    if (aguardando && aguardando.length > 0) {
      for (const lead of aguardando) {
        const inicio = lead.primeira_msg_cliente_em || lead.criado_em;
        if (calcularMinutosUteis(inicio, agora, config) < config.tempo_atencao_min) continue;
        await supabase.from('leads').update({ status: 'vacuo' }).eq('id', lead.id);
      }
    }

    const instanciaAlerta = config.alerta_instancia || INSTANCIA_ALERTAS;
    if (config.alerta_ativo) {
      const { data: leadsCriticos } = await supabase
        .from('leads')
        .select(
          'id, vendedora_id, telefone_cliente, primeira_msg_cliente_em, criado_em, ultima_mensagem, vendedoras(id, nome, loja_id, lojas(nome, telefone_gerente))'
        )
        .in('status', ['aguardando_resposta', 'vacuo'])
        .is('alerta_critico_enviado_em', null);

      const gruposCriticos = new Map();
      for (const lead of leadsCriticos || []) {
        const chave = `${lead.vendedora_id}:${lead.telefone_cliente || ''}`;
        if (!gruposCriticos.has(chave)) gruposCriticos.set(chave, []);
        gruposCriticos.get(chave).push(lead);
      }

      for (const grupo of gruposCriticos.values()) {
        const agoraCritico = Date.now();
        const candidato = grupo
          .map(lead => ({
            lead,
            minutosUteis: calcularMinutosUteis(
              lead.primeira_msg_cliente_em || lead.criado_em,
              agoraCritico,
              config
            )
          }))
          .sort((a, b) => b.minutosUteis - a.minutosUteis)[0];
        const { lead, minutosUteis } = candidato;
        if (minutosUteis < config.tempo_critico_min) continue;

        const destinatarios = [...new Set([
          lead.vendedoras?.lojas?.telefone_gerente,
          config.alerta_telefone_admin
        ].map(telefone => String(telefone || '').replace(/\D/g, '')).filter(Boolean))];
        if (destinatarios.length === 0) continue;

        const previa = String(lead.ultima_mensagem || '').slice(0, 120);
        const texto =
          `🚨 *ALERTA CRÍTICO - CRM Qbonita*\n` +
          `*Unidade:* ${lead.vendedoras?.lojas?.nome || 'Sem unidade'}\n` +
          `*Vendedora:* ${lead.vendedoras?.nome || 'Vendedora'}\n` +
          `*Cliente:* ${lead.telefone_cliente || 'Não informado'}\n` +
          `*Tempo sem resposta:* ${Math.floor(minutosUteis)} min úteis\n` +
          `*Última msg:* ${previa}`;
        const resultados = await Promise.all(destinatarios.map(telefone =>
          enviarWhatsAppAlerta(instanciaAlerta, telefone, texto)
        ));

        if (resultados.some(resultado => resultado.ok)) {
          let atualizacao = supabase
            .from('leads')
            .update({ alerta_critico_enviado_em: new Date().toISOString() })
            .eq('vendedora_id', lead.vendedora_id)
            .in('status', ['aguardando_resposta', 'vacuo']);
          atualizacao = lead.telefone_cliente
            ? atualizacao.eq('telefone_cliente', lead.telefone_cliente)
            : atualizacao.is('telefone_cliente', null);
          await atualizacao;
        }
      }
    }
  } catch (err) {
    console.error('Erro no detector de vácuo:', err);
  }
}, 60 * 1000);

const estadoAnteriorConexao = new Map();
const cooldownQueda = new Map();

setInterval(async () => {
  try {
    const config = await getConfig();
    if (!config.alerta_ativo) return;
    const instanciaAlerta = config.alerta_instancia || INSTANCIA_ALERTAS;

    const evoResp = await evoFetch('/instance/fetchInstances');
    if (!evoResp.ok || !Array.isArray(evoResp.data)) return;

    const estadoAtual = new Map();
    for (const item of evoResp.data) {
      const instancia = item.name || item.instance?.instanceName;
      const conexao = item.connectionStatus || item.instance?.state;
      if (instancia) estadoAtual.set(instancia, conexao === 'open');
    }

    const { data: vendedoras } = await supabase
      .from('vendedoras')
      .select('id, nome, instancia_evolution, loja_id, lojas(nome, telefone_gerente)')
      .eq('ativa', true);

    const instanciasVerificadas = new Set();
    for (const vendedora of vendedoras || []) {
      const instancia = vendedora.instancia_evolution;
      if (!instancia || instanciasVerificadas.has(instancia)) continue;
      instanciasVerificadas.add(instancia);

      const online = estadoAtual.get(instancia) || false;
      if (!estadoAnteriorConexao.has(instancia)) {
        estadoAnteriorConexao.set(instancia, online);
        continue;
      }

      const estavaOnline = estadoAnteriorConexao.get(instancia);
      estadoAnteriorConexao.set(instancia, online);
      const ultimoAviso = cooldownQueda.get(instancia) || 0;
      if (!estavaOnline || online || Date.now() - ultimoAviso <= 60 * 60 * 1000) continue;

      const destinatarios = [...new Set([
        vendedora.lojas?.telefone_gerente,
        config.alerta_telefone_admin
      ].map(telefone => String(telefone || '').replace(/\D/g, '')).filter(Boolean))];
      const texto =
        `🔌 *WHATSAPP DESCONECTADO - CRM Qbonita*\n` +
        `*Unidade:* ${vendedora.lojas?.nome || 'Sem unidade'}\n` +
        `*Vendedora:* ${vendedora.nome}\n` +
        'O WhatsApp perdeu conexão e a roleta está pulando esta vendedora até reconectar.';

      if (destinatarios.length > 0) {
        await Promise.all(destinatarios.map(telefone =>
          enviarWhatsAppAlerta(instanciaAlerta, telefone, texto)
        ));
        cooldownQueda.set(instancia, Date.now());
      }
    }
  } catch (err) {
    console.error('Erro no monitor de conexão WhatsApp:', err);
  }
}, 3 * 60 * 1000);

// Limpeza automática de mensagens com mais de 60 dias (mantém leads e métricas intactos)
async function limparMensagensAntigas() {
  try {
    const limite60Dias = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
    const { error } = await supabase
      .from('mensagens')
      .delete()
      .lt('criado_em', limite60Dias);
    if (!error) {
      console.log('🧹 Limpeza automática: mensagens com mais de 60 dias removidas.');
    }
  } catch (err) {
    console.error('Erro na limpeza automática:', err.message);
  }
}

setTimeout(limparMensagensAntigas, 30 * 1000);
setInterval(limparMensagensAntigas, 24 * 60 * 60 * 1000);

// ==========================================================
// 4. API REST PROTEGIDA (/api/*)
// ==========================================================

app.get('/api/dashboard', requireAuthApi, async (req, res) => {
  try {
    const periodo = req.query.periodo || 'hoje';
    const isAdmin = req.user.perfil === 'admin';
    const config = await getConfig();

    // 1. Busca lojas
    let queryLojas = supabase.from('lojas').select('*').order('id', { ascending: true });
    if (!isAdmin && req.user.loja_id) {
      queryLojas = queryLojas.eq('id', req.user.loja_id);
    }
    const { data: lojas } = await queryLojas;

    // 2. Busca vendedoras (gerente enxerga apenas a própria loja)
    let queryVendedoras = supabase
      .from('vendedoras')
      .select('*, lojas(nome)')
      .order('id', { ascending: true });

    if (!isAdmin) {
      if (!req.user.loja_id) {
        return res.json({
          agora: Date.now(),
          user: req.user,
          config,
          evolutionOnline: true,
          lojas: [],
          vendedoras: [],
          leads: [],
          ignorados: [],
          usuarios: []
        });
      }
      queryVendedoras = queryVendedoras.eq('loja_id', req.user.loja_id);
    }

    const { data: vendedoras } = await queryVendedoras;
    const idsVendedorasPermitidas = (vendedoras || []).map(v => v.id);

    // 3. Busca leads filtrados pelo período e pelas vendedoras permitidas
    let leads = [];
    if (isAdmin || idsVendedorasPermitidas.length > 0) {
      let queryLeads = supabase
        .from('leads')
        .select('*, vendedoras(nome, telefone, loja_id)')
        .order('id', { ascending: false })
        .limit(500);

      if (!isAdmin) {
        queryLeads = queryLeads.in('vendedora_id', idsVendedorasPermitidas);
      }

      if (periodo === 'hoje') {
        const inicioHoje = new Date();
        inicioHoje.setHours(0, 0, 0, 0);
        queryLeads = queryLeads.gte('criado_em', inicioHoje.toISOString());
      } else if (periodo === '7d') {
        queryLeads = queryLeads.gte('criado_em', new Date(Date.now() - 7 * 86400000).toISOString());
      } else if (periodo === '30d') {
        queryLeads = queryLeads.gte('criado_em', new Date(Date.now() - 30 * 86400000).toISOString());
      }

      const { data: leadsData } = await queryLeads;
      leads = leadsData || [];
    }

    // 4. Dados exclusivos do Admin + status das instâncias na Evolution
    const [evoResp, ignoradosResp, usuariosResp] = await Promise.all([
      evoFetch('/instance/fetchInstances'),
      isAdmin
        ? supabase.from('contatos_ignorados').select('*').order('id', { ascending: false })
        : Promise.resolve({ data: [] }),
      isAdmin
        ? supabase
            .from('usuarios')
            .select('id, nome, usuario, perfil, loja_id, ativo, criado_em, lojas(nome)')
            .order('id', { ascending: true })
        : Promise.resolve({ data: [] })
    ]);

    const statusEvo = {};
    if (evoResp.ok && Array.isArray(evoResp.data)) {
      for (const item of evoResp.data) {
        const nomeInst = item.name || item.instance?.instanceName;
        const conn = item.connectionStatus || item.instance?.state;
        if (nomeInst) statusEvo[nomeInst] = conn === 'open';
      }
    }

    const vendedorasComStatus = (vendedoras || []).map(v => ({
      ...v,
      loja_nome: v.lojas?.nome || 'Sem loja',
      conectado: Boolean(statusEvo[v.instancia_evolution])
    }));

    res.json({
      agora: Date.now(),
      user: req.user,
      config,
      evolutionOnline: evoResp.ok,
      ...(isAdmin
        ? { alertaInstanciaConectada: Boolean(statusEvo[INSTANCIA_ALERTAS]) }
        : {}),
      lojas: lojas || [],
      vendedoras: vendedorasComStatus,
      leads,
      ignorados: ignoradosResp.data || [],
      usuarios: usuariosResp.data || []
    });
  } catch (err) {
    console.error('Erro em /api/dashboard:', err);
    res.status(500).json({ error: 'Falha ao carregar dashboard.' });
  }
});

// ==========================================================
// GESTÃO DE VENDEDORAS (Admin = total | Gerente = pausar/ativar da sua loja)
// ==========================================================
app.post('/api/vendedoras', requireAuthApi, requireAdmin, async (req, res) => {
  try {
    const { nome, telefone, loja_id } = req.body;
    if (!nome || !telefone) {
      return res.status(400).json({ error: 'Nome e telefone são obrigatórios.' });
    }

    const telefoneLimpo = telefone.replace(/\D/g, '');
    const slug = nome
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '');
    const instancia = `${slug}_${telefoneLimpo.slice(-4)}`;

    const { data: menor } = await supabase
      .from('vendedoras')
      .select('total_leads')
      .eq('ativa', true)
      .order('total_leads', { ascending: true })
      .limit(1)
      .maybeSingle();

    const leadsIniciais = menor ? menor.total_leads : 0;

    await evoFetch('/instance/create', {
      method: 'POST',
      body: JSON.stringify({
        instanceName: instancia,
        qrcode: true,
        integration: 'WHATSAPP-BAILEYS',
        webhook: {
          url: 'http://host.docker.internal:3000/webhook',
          byEvents: false,
          base64: false,
          events: ['MESSAGES_UPSERT']
        }
      })
    });

    await evoFetch(`/webhook/set/${instancia}`, {
      method: 'POST',
      body: JSON.stringify({
        webhook: {
          enabled: true,
          url: 'http://host.docker.internal:3000/webhook',
          webhookByEvents: false,
          webhookBase64: false,
          events: ['MESSAGES_UPSERT']
        }
      })
    });

    const { data, error } = await supabase
      .from('vendedoras')
      .insert({
        nome: nome.trim(),
        telefone: telefoneLimpo,
        instancia_evolution: instancia,
        loja_id: loja_id ? Number(loja_id) : 1,
        ativa: true,
        total_leads: leadsIniciais
      })
      .select()
      .single();

    if (error) return res.status(400).json({ error: error.message });
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/vendedoras/:id', requireAuthApi, async (req, res) => {
  const { id } = req.params;
  const isAdmin = req.user.perfil === 'admin';

  // Se for gerente, só pode pausar/ativar vendedora da própria loja
  if (!isAdmin) {
    const { data: vend } = await supabase
      .from('vendedoras')
      .select('loja_id')
      .eq('id', id)
      .maybeSingle();

    if (!vend || vend.loja_id !== req.user.loja_id) {
      return res.status(403).json({ error: 'Você só pode gerenciar vendedoras da sua loja.' });
    }
    if (req.body.ativa === undefined) {
      return res.status(403).json({ error: 'Gerentes podem apenas pausar ou ativar vendedoras.' });
    }

    const { data, error } = await supabase
      .from('vendedoras')
      .update({ ativa: Boolean(req.body.ativa) })
      .eq('id', id)
      .select()
      .single();

    if (error) return res.status(400).json({ error: error.message });
    return res.json(data);
  }

  // Admin pode editar nome, telefone, status ativa e loja_id
  const campos = {};
  if (req.body.nome !== undefined) campos.nome = req.body.nome.trim();
  if (req.body.telefone !== undefined) campos.telefone = req.body.telefone.replace(/\D/g, '');
  if (req.body.ativa !== undefined) campos.ativa = Boolean(req.body.ativa);
  if (req.body.loja_id !== undefined) {
    campos.loja_id = req.body.loja_id ? Number(req.body.loja_id) : null;
  }

  const { data, error } = await supabase
    .from('vendedoras')
    .update(campos)
    .eq('id', id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

app.delete('/api/vendedoras/:id', requireAuthApi, requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { data: v } = await supabase
    .from('vendedoras')
    .select('instancia_evolution')
    .eq('id', id)
    .maybeSingle();

  // Tenta apagar no banco primeiro para não destruir a instância na Evolution à toa
  const { error } = await supabase.from('vendedoras').delete().eq('id', id);
  if (error) {
    console.error('Erro ao excluir vendedora:', error);
    return res.status(400).json({
      error: `Não foi possível excluir no banco: ${error.message}`
    });
  }

  if (v?.instancia_evolution) {
    await evoFetch(`/instance/delete/${v.instancia_evolution}`, { method: 'DELETE' });
  }

  res.json({ ok: true });
});

app.get('/api/qrcode/:instancia', requireAuthApi, requireAdmin, async (req, res) => {
  const instancia = req.params.instancia;

  // Garante que a instância existe na Evolution API antes de pedir o QR Code
  const evoResp = await evoFetch('/instance/fetchInstances');
  const existe = Array.isArray(evoResp.data) && evoResp.data.some(item =>
    (item.name || item.instance?.instanceName) === instancia
  );

  if (!existe) {
    const criacao = await evoFetch('/instance/create', {
      method: 'POST',
      body: JSON.stringify({
        instanceName: instancia,
        qrcode: true,
        integration: 'WHATSAPP-BAILEYS',
        webhook: {
          url: 'http://host.docker.internal:3000/webhook',
          byEvents: false,
          base64: false,
          events: ['MESSAGES_UPSERT']
        }
      })
    });

    if (criacao.data?.qrcode?.base64 || criacao.data?.base64) {
      return res.json(criacao.data.qrcode || criacao.data);
    }
  }

  const resp = await evoFetch(`/instance/connect/${instancia}`);
  res.json(resp.data);
});

app.post('/api/alertas/conectar', requireAuthApi, requireAdmin, async (req, res) => {
  try {
    const evoResp = await evoFetch('/instance/fetchInstances');
    if (!evoResp.ok || !Array.isArray(evoResp.data)) {
      return res.status(500).json({ error: 'Não foi possível consultar as instâncias da Evolution API.' });
    }

    const existe = evoResp.data.some(item =>
      (item.name || item.instance?.instanceName) === INSTANCIA_ALERTAS
    );
    if (!existe) {
      const criacao = await evoFetch('/instance/create', {
        method: 'POST',
        body: JSON.stringify({
          instanceName: INSTANCIA_ALERTAS,
          qrcode: true,
          integration: 'WHATSAPP-BAILEYS'
        })
      });
      if (!criacao.ok) {
        return res.status(500).json({ error: 'A Evolution API não conseguiu criar a instância dedicada de alertas.' });
      }
    }

    const { error } = await supabase
      .from('configuracoes')
      .upsert({ id: 1, alerta_instancia: INSTANCIA_ALERTAS });
    if (error) return res.status(500).json({ error: `Falha ao salvar instância de alertas: ${error.message}` });

    res.json({ ok: true, instancia: INSTANCIA_ALERTAS });
  } catch (err) {
    res.status(500).json({ error: `Falha ao conectar instância de alertas: ${err.message}` });
  }
});

// ==========================================================
// ATENDIMENTOS (Dispensar alerta e Ver Chat — validado por loja)
// ==========================================================
app.post('/api/leads/:id/resolver', requireAuthApi, async (req, res) => {
  const { id } = req.params;
  const { data: lead } = await supabase
    .from('leads')
    .select('vendedora_id, telefone_cliente, vendedoras(loja_id)')
    .eq('id', id)
    .maybeSingle();

  if (!lead) return res.status(404).json({ error: 'Atendimento não encontrado.' });

  if (req.user.perfil !== 'admin' && lead.vendedoras?.loja_id !== req.user.loja_id) {
    return res.status(403).json({ error: 'Sem permissão para este atendimento.' });
  }

  if (lead.telefone_cliente) {
    await supabase
      .from('leads')
      .update({ status: 'respondido', respondido_em: new Date().toISOString() })
      .eq('vendedora_id', lead.vendedora_id)
      .eq('telefone_cliente', lead.telefone_cliente)
      .in('status', ['aguardando_resposta', 'vacuo']);
  } else {
    await supabase
      .from('leads')
      .update({ status: 'respondido', respondido_em: new Date().toISOString() })
      .eq('id', id);
  }
  res.json({ ok: true });
});

app.get('/api/leads/:id/mensagens', requireAuthApi, async (req, res) => {
  const { data: lead } = await supabase
    .from('leads')
    .select('id, vendedoras(loja_id)')
    .eq('id', req.params.id)
    .maybeSingle();

  if (!lead) return res.status(404).json({ error: 'Atendimento não encontrado.' });

  if (req.user.perfil !== 'admin' && lead.vendedoras?.loja_id !== req.user.loja_id) {
    return res.status(403).json({ error: 'Sem permissão para visualizar esta conversa.' });
  }

  const { data } = await supabase
    .from('mensagens')
    .select('*')
    .eq('lead_id', req.params.id)
    .order('criado_em', { ascending: true });

  res.json(data || []);
});

// ==========================================================
// IGNORADOS E CONFIGURAÇÕES (Somente Admin)
// ==========================================================
app.post('/api/ignorados', requireAuthApi, requireAdmin, async (req, res) => {
  const { telefone, descricao } = req.body;
  if (!telefone) return res.status(400).json({ error: 'Telefone obrigatório.' });

  const telefoneLimpo = telefone.replace(/\D/g, '');
  await supabase.from('contatos_ignorados').upsert(
    { telefone: telefoneLimpo, descricao: (descricao || 'Contato interno').trim() },
    { onConflict: 'telefone' }
  );

  await supabase
    .from('leads')
    .delete()
    .eq('telefone_cliente', telefoneLimpo)
    .in('status', ['aguardando_resposta', 'vacuo']);

  res.json({ ok: true });
});

app.delete('/api/ignorados/:id', requireAuthApi, requireAdmin, async (req, res) => {
  await supabase.from('contatos_ignorados').delete().eq('id', req.params.id);
  res.json({ ok: true });
});

app.put('/api/config', requireAuthApi, requireAdmin, async (req, res) => {
  const tempoAtencao = Math.max(1, Number(req.body.tempo_atencao_min || 10));
  const tempoCritico = Math.max(tempoAtencao + 1, Number(req.body.tempo_critico_min || 20));
  const mensagemRoleta = (req.body.mensagem_roleta || '').trim();
  const horarioAbertura = req.body.horario_abertura ?? '08:30';
  const horarioFechamento = req.body.horario_fechamento ?? '17:00';
  const diasFuncionamento = req.body.dias_funcionamento ?? [1, 2, 3, 4, 5, 6];
  const alertaAtivo = req.body.alerta_ativo === true;
  const alertaInstancia = INSTANCIA_ALERTAS;
  const alertaTelefoneAdmin = String(req.body.alerta_telefone_admin || '').replace(/\D/g, '');
  const horarioValido = horario =>
    typeof horario === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.test(horario);

  if (
    !horarioValido(horarioAbertura) ||
    !horarioValido(horarioFechamento) ||
    !Array.isArray(diasFuncionamento) ||
    !diasFuncionamento.every(dia => Number.isInteger(dia) && dia >= 0 && dia <= 6)
  ) {
    return res.status(400).json({ error: 'Horários ou dias de funcionamento inválidos.' });
  }

  await supabase.from('configuracoes').upsert({
    id: 1,
    tempo_atencao_min: tempoAtencao,
    tempo_critico_min: tempoCritico,
    horario_abertura: horarioAbertura,
    horario_fechamento: horarioFechamento,
    dias_funcionamento: diasFuncionamento,
    alerta_ativo: alertaAtivo,
    alerta_instancia: alertaInstancia,
    alerta_telefone_admin: alertaTelefoneAdmin,
    mensagem_roleta: mensagemRoleta || 'Oi! Vim pelo Instagram da Qbonita e gostaria de informações 💕'
  });

  res.json({ ok: true });
});

app.post('/api/alertas/testar', requireAuthApi, requireAdmin, async (req, res) => {
  try {
    const config = await getConfig();
    if (!config.alerta_telefone_admin) {
      return res.status(400).json({
        error: 'Configure o WhatsApp do Admin antes de testar.'
      });
    }

    const resultado = await enviarWhatsAppAlerta(
      config.alerta_instancia || INSTANCIA_ALERTAS,
      config.alerta_telefone_admin,
      '✅ Teste de alerta do CRM Qbonita funcionando!'
    );
    if (!resultado.ok) {
      return res.status(500).json({ error: 'A Evolution API não conseguiu enviar a mensagem de teste.' });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: `Falha ao testar alerta: ${err.message}` });
  }
});

app.get('/api/relatorios-ia', requireAuthApi, requireAdmin, async (req, res) => {
  const { data, error } = await supabase
    .from('relatorios_ia')
    .select('*, lojas(nome)')
    .order('criado_em', { ascending: false })
    .limit(15);

  if (error) return res.status(500).json({ error: `Falha ao carregar relatórios: ${error.message}` });
  res.json(data || []);
});

app.post('/api/relatorios-ia/gerar', requireAuthApi, requireAdmin, async (req, res) => {
  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(400).json({ error: 'Configure GEMINI_API_KEY no arquivo .env para gerar relatórios.' });
    }

    const corpo = req.body || {};
    const diasInformados = corpo.dias === undefined || corpo.dias === null || corpo.dias === ''
      ? 7
      : Number(corpo.dias);
    if (!Number.isFinite(diasInformados)) {
      return res.status(400).json({ error: 'O período em dias é inválido.' });
    }
    const dias = Math.min(30, Math.max(1, Math.floor(diasInformados)));
    let lojaId = null;
    if (corpo.loja_id !== undefined && corpo.loja_id !== null && corpo.loja_id !== '') {
      lojaId = Number(corpo.loja_id);
      if (!Number.isInteger(lojaId)) {
        return res.status(400).json({ error: 'A unidade informada é inválida.' });
      }
    }

    const desdeIso = new Date(Date.now() - dias * 86400000).toISOString();
    const { data: mensagens, error: erroMensagens } = await supabase
      .from('mensagens')
      .select(
        'id, lead_id, remetente, conteudo, criado_em, leads(id, telefone_cliente, status, vendedora_id, vendedoras(nome, loja_id, lojas(nome)))'
      )
      .gte('criado_em', desdeIso)
      .order('criado_em', { ascending: false })
      .limit(800);

    if (erroMensagens) {
      return res.status(500).json({ error: `Falha ao buscar mensagens: ${erroMensagens.message}` });
    }

    const mensagensFiltradas = (mensagens || []).filter(mensagem => {
      const lead = Array.isArray(mensagem.leads) ? mensagem.leads[0] : mensagem.leads;
      const vendedora = Array.isArray(lead?.vendedoras) ? lead.vendedoras[0] : lead?.vendedoras;
      return lojaId === null || Number(vendedora?.loja_id) === lojaId;
    });

    if (mensagensFiltradas.length === 0) {
      return res.status(400).json({ error: 'Nenhuma mensagem encontrada nesse período para analisar.' });
    }

    const mensagensCronologicas = mensagensFiltradas.sort(
      (a, b) => new Date(a.criado_em) - new Date(b.criado_em)
    );
    const grupos = new Map();
    for (const mensagem of mensagensCronologicas) {
      const lead = Array.isArray(mensagem.leads) ? mensagem.leads[0] : mensagem.leads;
      const vendedora = Array.isArray(lead?.vendedoras) ? lead.vendedoras[0] : lead?.vendedoras;
      const loja = Array.isArray(vendedora?.lojas) ? vendedora.lojas[0] : vendedora?.lojas;
      const nomeLoja = loja?.nome || 'Sem unidade';
      const nomeVendedora = vendedora?.nome || 'Vendedora desconhecida';
      const clienteId = lead?.telefone_cliente || `lead-${lead?.id || mensagem.lead_id}`;
      const chave = `${vendedora?.loja_id || 'sem-loja'}\u0000${
        vendedora?.id || lead?.vendedora_id || nomeVendedora
      }\u0000${clienteId}`;
      if (!grupos.has(chave)) {
        grupos.set(chave, {
          nomeLoja,
          nomeVendedora,
          cliente: `Cliente ${grupos.size + 1}`,
          mensagens: []
        });
      }
      grupos.get(chave).mensagens.push(
        `[${new Date(mensagem.criado_em).toLocaleString('pt-BR')}] ${mensagem.remetente || 'desconhecido'}: ${String(
          mensagem.conteudo || ''
        ).slice(0, 180)}`
      );
    }

    const transcricao = [...grupos.values()]
      .map(grupo =>
        `Loja: ${grupo.nomeLoja} > Vendedora: ${grupo.nomeVendedora} > Cliente: ${grupo.cliente}\n` +
        grupo.mensagens.join('\n')
      )
      .join('\n\n');
    const modelo = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
    const geminiResp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelo)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(60000),
        body: JSON.stringify({
          systemInstruction: {
            parts: [{
              text:
                'Você é uma consultora de excelência comercial da Qbonita Festa, loja de vestidos de festa. ' +
                'Faça uma auditoria direta, prática e baseada somente nas conversas fornecidas. ' +
                'Não invente fatos, resultados ou intenções. Avalie qualidade, clareza, condução para visita e fechamento, ' +
                'identifique padrões de dúvidas e objeções, e escreva em português do Brasil. ' +
                'Estruture exatamente em quatro seções com títulos Markdown: ### Resumo Executivo, ' +
                '### Diagnóstico por Vendedora, ### Principais Dúvidas e Objeções das Clientes e ### Plano de Ação Prático. ' +
                'No plano, dê de 3 a 5 orientações objetivas para as gerentes aplicarem nesta semana.'
            }]
          },
          contents: [{
            role: 'user',
            parts: [{
              text: `Analise as conversas dos últimos ${dias} dias${
                lojaId === null ? ' de todas as unidades' : ' da unidade selecionada'
              }. Separe o diagnóstico por vendedora e use exemplos observáveis, sem expor telefone de cliente no relatório.\n\n${transcricao}`
            }]
          }],
          generationConfig: { temperature: 0.3 }
        })
      }
    );

    const geminiData = await geminiResp.json().catch(() => ({}));
    if (!geminiResp.ok) {
      const detalhe = geminiData.error?.message || 'Resposta inválida da API Gemini.';
      return res.status(502).json({ error: `Falha na API Gemini: ${detalhe}` });
    }

    const conteudo = geminiData.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!conteudo) {
      return res.status(502).json({ error: 'A API Gemini não retornou conteúdo para o relatório.' });
    }

    const { data: relatorio, error: erroSalvar } = await supabase
      .from('relatorios_ia')
      .insert({ loja_id: lojaId, periodo_dias: dias, conteudo })
      .select('*, lojas(nome)')
      .single();

    if (erroSalvar) {
      return res.status(500).json({ error: `Falha ao salvar relatório: ${erroSalvar.message}` });
    }
    res.json(relatorio);
  } catch (err) {
    res.status(500).json({ error: `Falha ao gerar relatório: ${err.message}` });
  }
});

app.post('/api/relatorios-ia/:id/whatsapp', requireAuthApi, requireAdmin, async (req, res) => {
  try {
    const { data: relatorio, error } = await supabase
      .from('relatorios_ia')
      .select('*, lojas(nome, telefone_gerente)')
      .eq('id', req.params.id)
      .maybeSingle();
    if (error) return res.status(500).json({ error: `Falha ao buscar relatório: ${error.message}` });
    if (!relatorio) return res.status(404).json({ error: 'Relatório não encontrado.' });

    const config = await getConfig();
    const adminTelefone = String(config.alerta_telefone_admin || '').replace(/\D/g, '');
    const loja = Array.isArray(relatorio.lojas) ? relatorio.lojas[0] : relatorio.lojas;
    const gerenteTelefone = String(loja?.telefone_gerente || '').replace(/\D/g, '');
    if (!adminTelefone) {
      return res.status(400).json({ error: 'Configure o WhatsApp do Admin nas configurações de alertas.' });
    }
    if (req.body?.enviarGerente === true && relatorio.loja_id && !gerenteTelefone) {
      return res.status(400).json({ error: 'Esta unidade ainda não tem WhatsApp de gerente configurado.' });
    }

    const destinatarios = new Map([[adminTelefone, 'Admin']]);
    if (req.body?.enviarGerente === true && relatorio.loja_id && gerenteTelefone) {
      if (!destinatarios.has(gerenteTelefone)) destinatarios.set(gerenteTelefone, 'Gerente');
    }

    const textoCompleto = `📊 *Relatório Crítico Semanal - Qbonita Festa*\n${
      loja?.nome ? `*Unidade:* ${loja.nome}\n` : '*Unidade:* Todas as unidades\n'
    }*Período:* ${relatorio.periodo_dias} dias\n\n${relatorio.conteudo}`;
    const blocos = [];
    let restante = textoCompleto;
    while (restante.length > 3400) {
      let limite = restante.lastIndexOf('\n', 3400);
      if (limite < 1) limite = 3400;
      blocos.push(restante.slice(0, limite));
      restante = restante.slice(limite).replace(/^\n/, '');
    }
    if (restante.length > 0) blocos.push(restante);

    const instancia = config.alerta_instancia || INSTANCIA_ALERTAS;
    const falhas = [];
    for (const [telefone, nome] of destinatarios) {
      for (let indice = 0; indice < blocos.length; indice += 1) {
        const sufixo = blocos.length > 1 ? `\n\n(${indice + 1}/${blocos.length})` : '';
        const resultado = await enviarWhatsAppAlerta(instancia, telefone, `${blocos[indice]}${sufixo}`);
        if (!resultado.ok) {
          falhas.push(nome);
          break;
        }
      }
    }

    if (falhas.length > 0) {
      return res.status(502).json({ error: `Falha ao enviar o relatório para: ${falhas.join(', ')}.` });
    }
    res.json({ ok: true, enviados: destinatarios.size });
  } catch (err) {
    res.status(500).json({ error: `Falha ao enviar relatório: ${err.message}` });
  }
});

// ==========================================================
// GESTÃO DE LOJAS E USUÁRIOS (Somente Admin)
// ==========================================================
app.post('/api/lojas', requireAuthApi, requireAdmin, async (req, res) => {
  const nome = (req.body.nome || '').trim();
  if (!nome) return res.status(400).json({ error: 'Nome da loja é obrigatório.' });

  const telefoneGerente = String(req.body.telefone_gerente || '').replace(/\D/g, '') || null;
  const { data, error } = await supabase
    .from('lojas')
    .insert({ nome, telefone_gerente: telefoneGerente })
    .select()
    .single();
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

app.patch('/api/lojas/:id', requireAuthApi, requireAdmin, async (req, res) => {
  const atualizacao = {};
  if (req.body.nome !== undefined) {
    const nome = String(req.body.nome || '').trim();
    if (!nome) return res.status(400).json({ error: 'Nome da loja é obrigatório.' });
    atualizacao.nome = nome;
  }
  if (req.body.telefone_gerente !== undefined) {
    atualizacao.telefone_gerente = String(req.body.telefone_gerente || '').replace(/\D/g, '') || null;
  }
  if (Object.keys(atualizacao).length === 0) {
    return res.status(400).json({ error: 'Informe o nome ou telefone do gerente para atualizar.' });
  }

  const { data, error } = await supabase
    .from('lojas')
    .update(atualizacao)
    .eq('id', req.params.id)
    .select()
    .single();
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

app.delete('/api/lojas/:id', requireAuthApi, requireAdmin, async (req, res) => {
  await supabase.from('lojas').delete().eq('id', req.params.id);
  res.json({ ok: true });
});

app.post('/api/usuarios', requireAuthApi, requireAdmin, async (req, res) => {
  const nome = (req.body.nome || '').trim();
  const usuario = (req.body.usuario || '').trim().toLowerCase();
  const senha = req.body.senha || '';
  const perfil = req.body.perfil === 'admin' ? 'admin' : 'gerente';
  const loja_id = perfil === 'gerente' && req.body.loja_id ? Number(req.body.loja_id) : null;

  if (!nome || !usuario || senha.length < 4) {
    return res
      .status(400)
      .json({ error: 'Preencha nome, usuário e uma senha com pelo menos 4 caracteres.' });
  }

  if (perfil === 'gerente' && !loja_id) {
    return res.status(400).json({ error: 'Selecione qual unidade de loja essa gerente vai acessar.' });
  }

  const { data, error } = await supabase
    .from('usuarios')
    .insert({
      nome,
      usuario,
      senha_hash: hashSenha(senha),
      perfil,
      loja_id,
      ativo: true
    })
    .select('id, nome, usuario, perfil, loja_id, ativo')
    .single();

  if (error) {
    if (error.code === '23505') {
      return res.status(400).json({ error: 'Já existe um usuário com esse login.' });
    }
    return res.status(400).json({ error: error.message });
  }

  res.json(data);
});

app.patch('/api/usuarios/:id', requireAuthApi, requireAdmin, async (req, res) => {
  const campos = {};
  if (req.body.nome !== undefined) campos.nome = req.body.nome.trim();
  if (req.body.usuario !== undefined) campos.usuario = req.body.usuario.trim().toLowerCase();
  if (req.body.perfil !== undefined) {
    campos.perfil = req.body.perfil === 'admin' ? 'admin' : 'gerente';
  }
  if (req.body.loja_id !== undefined) {
    campos.loja_id = req.body.loja_id ? Number(req.body.loja_id) : null;
  }
  if (req.body.ativo !== undefined) campos.ativo = Boolean(req.body.ativo);
  if (req.body.senha && req.body.senha.length >= 4) {
    campos.senha_hash = hashSenha(req.body.senha);
  }

  const { data, error } = await supabase
    .from('usuarios')
    .update(campos)
    .eq('id', req.params.id)
    .select('id, nome, usuario, perfil, loja_id, ativo')
    .single();

  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

app.delete('/api/usuarios/:id', requireAuthApi, requireAdmin, async (req, res) => {
  if (String(req.params.id) === String(req.user.id)) {
    return res.status(400).json({ error: 'Você não pode excluir o seu próprio usuário logado.' });
  }
  await supabase.from('usuarios').delete().eq('id', req.params.id);
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  await garantirAdminInicial();
  console.log(`🚀 CRM Qbonita rodando em http://localhost:${PORT}`);
  console.log(`🔐 Tela de Login: http://localhost:${PORT}/login`);
});