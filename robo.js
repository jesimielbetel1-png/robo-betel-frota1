// Robô de WhatsApp do Betel Frota (aviso diário das demandas).
// Roda no GitHub Actions quando o Supabase chama: envia a fila com calma e desliga.
// MODO=parear  gera o código de 8 letras para conectar o celular do robô
// MODO=enviar  envia as mensagens pendentes da tabela robo_mensagens
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion, Browsers } from '@whiskeysockets/baileys';
import pino from 'pino';
import fs from 'node:fs/promises';
import path from 'node:path';

const URL_ = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = process.env.SUPABASE_KEY || '';
const MODO = process.env.MODO === 'parear' ? 'parear' : 'enviar';
const DIR = 'sessao';
if (!URL_ || !KEY) { console.error('Faltam os segredos SUPABASE_URL e SUPABASE_SECRET_KEY no GitHub.'); process.exit(1); }

const H = { apikey: KEY, 'Content-Type': 'application/json' };
if (KEY.startsWith('eyJ')) H.Authorization = 'Bearer ' + KEY;   // chave antiga service_role
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const entre = (a, b) => Math.round(a + Math.random() * (b - a));
const agora = () => new Date().toISOString();
const LOGS = [];
const log = (...a) => { const h = new Date().toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo' }); console.log(h, ...a); LOGS.push(h + ' ' + a.join(' ')); if (LOGS.length > 60) LOGS.shift(); };
const mascara = (t) => String(t).slice(0, 4) + '*****' + String(t).slice(-2);

async function api(method, p, body, prefer = 'return=representation') {
  const r = await fetch(`${URL_}/rest/v1/${p}`, { method, headers: { ...H, Prefer: prefer }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${p.split('?')[0]}: ${r.status} ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : null;
}
const upsert = (tab, rows, conflito) => api('POST', `${tab}?on_conflict=${conflito}`, rows, 'resolution=merge-duplicates,return=minimal');
const setStatus = (chave, valor) => upsert('robo_status', [{ chave, valor: valor == null ? null : String(valor), atualizado_em: agora() }], 'chave').catch((e) => log('aviso:', e.message));
const getStatus = async (chave) => (await api('GET', `robo_status?chave=eq.${chave}&select=valor`))[0]?.valor || null;
const patchMsg = (id, campos) => api('PATCH', `robo_mensagens?id=eq.${id}`, campos, 'return=minimal');

// ---------- sessão guardada no Supabase ----------
// o Supabase devolve no máximo 1000 linhas por vez: a sessão passa disso (chaves),
// então busca em páginas. Sem isso o creds.json ficava de fora e o WhatsApp pedia para conectar de novo.
async function todasLinhas(select) {
  const todas = [];
  for (let de = 0; ; de += 500) {
    const pg = await api('GET', `robo_sessao?select=${select}&order=arquivo.asc&limit=500&offset=${de}`);
    todas.push(...pg);
    if (pg.length < 500) break;
  }
  return todas;
}
async function baixarSessao() {
  await fs.rm(DIR, { recursive: true, force: true });
  await fs.mkdir(DIR, { recursive: true });
  const rows = await todasLinhas('arquivo,conteudo');
  for (const r of rows) await fs.writeFile(path.join(DIR, r.arquivo), r.conteudo);
  const temCreds = rows.some((r) => r.arquivo === 'creds.json');
  log(`Sessão baixada: ${rows.length} arquivo(s)${temCreds ? '' : ' (sem creds.json!)'}.`);
  return temCreds ? rows.length : 0;
}
let filaSalvar = Promise.resolve(), timerSalvar = null;
function salvarSessao() {
  filaSalvar = filaSalvar.then(async () => {
    const arquivos = await fs.readdir(DIR).catch(() => []);
    const rows = [];
    for (const f of arquivos) rows.push({ arquivo: f, conteudo: await fs.readFile(path.join(DIR, f), 'utf8'), atualizado_em: agora() });
    for (let i = 0; i < rows.length; i += 200) await upsert('robo_sessao', rows.slice(i, i + 200), 'arquivo');
  }).catch((e) => log('erro ao salvar sessão:', e.message));
  return filaSalvar;
}
function agendarSalvar() { clearTimeout(timerSalvar); timerSalvar = setTimeout(salvarSessao, 1500); }
// apaga do banco só os arquivos que não existem mais aqui (em lotes pequenos, para não estourar o endereço)
async function limparSessaoAntiga() {
  try {
    const locais = new Set(await fs.readdir(DIR).catch(() => []));
    if (!locais.has('creds.json')) return;   // nunca limpa sem ter a sessão completa aqui
    const velhos = (await todasLinhas('arquivo')).map((r) => r.arquivo).filter((a) => !locais.has(a));
    for (let i = 0; i < velhos.length; i += 80) {
      const lista = velhos.slice(i, i + 80).map((a) => `"${a.replace(/"/g, '')}"`).join(',');
      await api('DELETE', `robo_sessao?arquivo=in.(${encodeURIComponent(lista)})`, undefined, 'return=minimal');
    }
  } catch (e) { log('aviso ao limpar sessão:', e.message); }
}
const apagarSessao = () => api('DELETE', 'robo_sessao?arquivo=neq.__x__', undefined, 'return=minimal');

// ---------- reenvio para quem não conseguiu abrir ("Aguardando mensagem") ----------
const enviadasMem = new Map();
const cacheTentativas = (() => { const m = new Map(); return { get: (k) => m.get(k), set: (k, v) => { m.set(k, v); }, del: (k) => { m.delete(k); }, flushAll: () => m.clear() }; })();
async function getMessage(key) {
  const t = enviadasMem.get(key?.id);
  if (t) return typeof t === 'string' ? { conversation: t } : t;
  try {
    const r = (await api('GET', `robo_mensagens?wa_id=eq.${encodeURIComponent(key?.id || '')}&select=texto`))[0];
    if (r) return { conversation: r.texto };
  } catch {}
  return undefined;
}

// ---------- conexão ----------
let sock, aberto = false, encerrando = false, saiu = false, conectou = false, sessaoPerdida = false;
async function conectar() {
  const { state, saveCreds } = await useMultiFileAuthState(DIR);
  const setKeys = state.keys.set.bind(state.keys);
  state.keys.set = async (dados) => { await setKeys(dados); agendarSalvar(); };
  // versão do WhatsApp Web: pega a versão VIVA do web.whatsapp.com (a do repositório do Baileys ficou velha e o WhatsApp recusa com 405)
  let version;
  try { const r = await fetchLatestWaWebVersion({}); if (r?.version && !r.error) version = r.version; } catch {}
  if (!version) { try { ({ version } = await fetchLatestBaileysVersion()); } catch {} }
  if (!version || version[2] < 1047506285) version = [2, 3000, 1047506285];
  log('Versão do WhatsApp Web:', version.join('.'));
  sock = makeWASocket({
    auth: state, version, logger: pino({ level: 'silent' }), browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false, syncFullHistory: false, printQRInTerminal: false,
    getMessage, msgRetryCounterCache: cacheTentativas,
  });
  sock.ev.on('creds.update', async () => { await saveCreds(); agendarSalvar(); });
  sock.ev.on('connection.update', (u) => {
    if (u.connection && u.connection !== 'open') log('Conexão:', u.connection);
    // no modo enviar, pedir QR quer dizer que a sessão salva não vale mais: precisa conectar o número de novo
    if (u.qr && MODO === 'enviar' && !sessaoPerdida) { sessaoPerdida = true; log('A sessão salva não vale mais (o WhatsApp pediu para conectar de novo).'); }
    if (u.connection === 'open') { aberto = true; conectou = true; log('WhatsApp conectado.'); }
    if (u.connection === 'close') {
      aberto = false;
      const cod = u.lastDisconnect?.error?.output?.statusCode;
      const motivo = [cod, u.lastDisconnect?.error?.message, JSON.stringify(u.lastDisconnect?.error?.data || '')].join(' · ').slice(0, 400);
      setStatus('ultimo_erro', new Date().toISOString() + ' · ' + motivo);
      if (cod === DisconnectReason.loggedOut) { saiu = true; log('O WhatsApp recusou a sessão (401):', motivo); return; }
      if (!encerrando) { log('Conexão caiu (código', cod, '). Reconectando…'); setTimeout(() => conectar().catch((e) => log('erro:', e.message)), 2500); }
    }
  });
  return state;
}
async function esperarAberto(ms) {
  const fim = Date.now() + ms;
  while (Date.now() < fim) { if (aberto || saiu || sessaoPerdida) return aberto; await sleep(500); }
  return aberto;
}
async function encerrar(codigo = 0) {
  encerrando = true;
  clearTimeout(timerSalvar);
  try { sock?.end?.(undefined); } catch {}
  await sleep(1500);   // deixa o Baileys gravar as últimas chaves antes de salvar
  if (conectou && !saiu) { await salvarSessao(); await limparSessaoAntiga(); }
  await setStatus('ultima_rodada', LOGS.join('\n'));
  process.exit(codigo);
}

// ---------- parear: gera o código para digitar no celular do robô ----------
async function parear() {
  const numero = (await getStatus('numero') || '').replace(/\D/g, '');
  if (!numero) { await setStatus('situacao', 'informe o número do robô no app'); return encerrar(1); }
  await apagarSessao().catch(() => {});
  await fs.rm(DIR, { recursive: true, force: true }); await fs.mkdir(DIR, { recursive: true });
  await setStatus('situacao', 'gerando código…');
  const state = await conectar();
  await sleep(4000);
  if (!state.creds.registered) {
    const codigo = await sock.requestPairingCode(numero);
    const bonito = codigo?.length === 8 ? codigo.slice(0, 4) + '-' + codigo.slice(4) : codigo;
    log('Código gerado para', mascara(numero), ':', bonito);
    await setStatus('codigo', bonito);
    await setStatus('situacao', 'digite o código no celular do robô');
  }
  // espera a pessoa digitar o código (até 5 min); o WhatsApp reinicia a conexão uma vez depois disso
  const fim = Date.now() + 5 * 60e3;
  while (Date.now() < fim && !(conectou && aberto) && !saiu) await sleep(1000);
  if (conectou) {
    log('Número conectado. Sincronizando com o celular (1 minuto)…');
    await salvarSessao();
    await sleep(60000);   // o primeiro sincronismo precisa terminar, senão o celular derruba o aparelho conectado
    await salvarSessao();
    await setStatus('codigo', null);
    await setStatus('situacao', 'conectado');
    await setStatus('conectado_em', agora());
    log('Enviando o que ficou na fila…');
    return fila();
  }
  await setStatus('codigo', null);
  await setStatus('situacao', 'o código expirou: gere outro');
  return encerrar(1);
}

// ---------- enviar a fila ----------
async function enviar() {
  const n = await baixarSessao();
  if (!n) { await setStatus('situacao', 'desconectado: conecte o número do robô'); log('Sem sessão salva.'); return encerrar(1); }
  await conectar();
  let ok = await esperarAberto(90e3);
  if (!ok && (saiu || sessaoPerdida)) {
    // às vezes o WhatsApp recusa só aquela tentativa: espera e tenta de novo com a mesma sessão
    log('Recusou a sessão. Nova tentativa em 40 s…');
    encerrando = true; try { sock?.end?.(undefined); } catch {} await sleep(40000);
    encerrando = false; saiu = false; sessaoPerdida = false; aberto = false;
    await baixarSessao(); await conectar();
    ok = await esperarAberto(90e3);
  }
  if (!ok) {
    // a sessão fica guardada (só é trocada quando alguém toca em "Conectar o número")
    if (saiu || sessaoPerdida) { await setStatus('situacao', 'desconectado: conecte o número do robô de novo'); log('Robô desconectado: é preciso tocar em "Conectar o número" no app.'); }
    else { await setStatus('situacao', 'não conseguiu conectar ao WhatsApp: confira se o celular do robô está ligado e com internet'); log('Não conseguiu abrir a conexão com o WhatsApp em 90 s.'); }
    return encerrar(1);
  }
  await setStatus('situacao', 'conectado');
  await sleep(entre(4000, 8000));   // espera a conexão assentar antes de mandar
  await salvarGrupos();
  return fila();
}

// envia o que estiver pendente (usado também logo depois de conectar o número)
// janela permitida para mensagens da qualidade e dos obreiros: 05:50 até 22:29 em America/Sao_Paulo
function horaObreiros() {
  const [h, mi] = new Date().toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour12: false }).split(':').map(Number);
  const t = h * 60 + mi;
  return t >= 5 * 60 + 50 && t < 22 * 60 + 30;
}

// guarda a lista de grupos em que o robô está (id + nome), para os sistemas escolherem o grupo de destino
async function salvarGrupos() {
  try {
    const g = await sock.groupFetchAllParticipating();
    const lista = Object.values(g || {}).map((x) => ({ id: x.id, nome: x.subject || '' })).sort((a, b) => a.nome.localeCompare(b.nome));
    await setStatus('grupos', JSON.stringify(lista));
    log(`Grupos do robô: ${lista.length}.`);
  } catch (e) { log('aviso: não leu os grupos:', e.message); }
}

async function fila() {
  let enviadas = 0, erros = 0; const inicio = Date.now();
  for (let i = 0; i < 300; i++) {
    if (Date.now() - inicio > 28 * 60e3) { log('Tempo da rodada esgotado; o restante fica para a próxima.'); break; }
    if (!aberto) { if (!(await esperarAberto(60e3))) break; }
    // prioridade: 1) logística (código de viagem, avisos)  2) agenda, portal, layouts  3) financeiro  4) qualidade  5) obreiros
    // qualidade e obreiros só entre 05h50 e 22h30 (horário de Brasília); fora disso ficam na fila
    const m = (await api('GET', 'robo_mensagens?status=eq.pendente&tipo=not.like.externo:*&order=id.asc&limit=1&select=*'))[0]
           || (await api('GET', 'robo_mensagens?status=eq.pendente&tipo=like.externo:*&tipo=not.in.(%22externo:obreiros%22,%22externo:qualidade%22,%22externo:financeiro%22)&order=id.asc&limit=1&select=*'))[0]
           || (await api('GET', 'robo_mensagens?status=eq.pendente&tipo=eq.externo:financeiro&order=id.asc&limit=1&select=*'))[0]
           || (horaObreiros() ? (await api('GET', 'robo_mensagens?status=eq.pendente&tipo=eq.externo:qualidade&order=id.asc&limit=1&select=*'))[0] : null)
           || (horaObreiros() ? (await api('GET', 'robo_mensagens?status=eq.pendente&tipo=eq.externo:obreiros&order=id.asc&limit=1&select=*'))[0] : null);
    if (!m) break;
    // aviso velho (ex.: robô ficou parado) não vale mais: cancela em vez de mandar atrasado
    if (Date.now() - new Date(m.criado_em).getTime() > 12 * 3600e3) { await patchMsg(m.id, { status: 'cancelado', erro: 'ficou mais de 12 h na fila' }); continue; }
    // reserva a mensagem (só se ainda estiver pendente)
    const pega = await api('PATCH', `robo_mensagens?id=eq.${m.id}&status=eq.pendente`, { status: 'enviando', tentativas: m.tentativas + 1 });
    if (!pega?.length) continue;
    try {
      // destino pode ser um grupo (id terminado em @g.us) ou um número
      const grupo = /@g\.us$/.test(String(m.telefone).trim());
      const fone = grupo ? String(m.telefone).trim() : String(m.telefone).replace(/\D/g, '');
      const [w] = grupo ? [{ exists: true, jid: fone }] : await sock.onWhatsApp(fone);
      if (!w?.exists) { await patchMsg(m.id, { status: 'erro', erro: 'número sem WhatsApp' }); erros++; continue; }
      await sock.presenceSubscribe(w.jid).catch(() => {});
      await sock.sendPresenceUpdate('composing', w.jid).catch(() => {});
      await sleep(Math.min(9000, 2500 + m.texto.length * 8));   // "digitando…" proporcional ao tamanho
      // com anexo (só PDF): o texto vai como legenda do documento
      const pdf = m.anexo_b64 ? Buffer.from(m.anexo_b64, 'base64') : null;
      const res = await sock.sendMessage(w.jid, pdf ? { document: pdf, mimetype: 'application/pdf', fileName: m.anexo_nome || 'documento.pdf', caption: m.texto } : { text: m.texto });
      const waId = res?.key?.id || null;
      if (waId) enviadasMem.set(waId, pdf && res.message ? res.message : m.texto);
      await sock.sendPresenceUpdate('paused', w.jid).catch(() => {});
      await patchMsg(m.id, { status: 'enviado', enviado_em: agora(), erro: null, wa_id: waId, ...(pdf ? { anexo_b64: null } : {}) });
      enviadas++; log(`Enviada #${m.id} para ${mascara(fone)}.`);
    } catch (e) {
      erros++; log(`Erro na #${m.id}:`, e.message);
      await patchMsg(m.id, { status: m.tentativas + 1 >= 3 ? 'erro' : 'pendente', erro: String(e.message).slice(0, 300) }).catch(() => {});
    }
    await sleep(entre(15000, 35000));   // intervalo entre mensagens, como uma pessoa
  }
  log(`Fim: ${enviadas} enviada(s), ${erros} com erro.`);
  if (enviadas) await setStatus('ultimo_envio', agora());
  // fica online mais um pouco para atender pedidos de reenvio de quem não conseguiu abrir
  log('Aguardando confirmações de entrega…');
  await sleep(enviadas ? 45000 : 5000);
  return encerrar(0);
}

(async () => {
  log('Robô Betel Frota · modo', MODO);
  try { MODO === 'parear' ? await parear() : await enviar(); }
  catch (e) { log('Falhou:', e.message); await setStatus('situacao', 'erro: ' + String(e.message).slice(0, 120)); await encerrar(1); }
})();
