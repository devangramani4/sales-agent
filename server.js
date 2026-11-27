// Sales Agent: calls new leads within minutes, follows up 5x, logs every call
// Twilio outbound call -> OpenAI Realtime voice agent -> MySQL call log
import 'dotenv/config';
import Fastify from 'fastify';
import formbody from '@fastify/formbody';
import websocket from '@fastify/websocket';
import WebSocket from 'ws';
import mysql from 'mysql2/promise';

const E = process.env;
const TZ = E.TZ_NAME || 'Asia/Kolkata';
const HOST = E.PUBLIC_HOST;
const FOLLOWUP_GAPS = (E.FOLLOWUP_GAPS_MIN || '60,240,1440,2880,4320').split(',').map(Number); // 1h, 4h, 1d, 2d, 3d
const MAX_ATTEMPTS = 1 + FOLLOWUP_GAPS.length; // first call + 5 follow-ups
const CALL_START = E.CALL_START || '10:00', CALL_END = E.CALL_END || '20:00';
const CALL_DAYS = (E.CALL_DAYS || 'Mon,Tue,Wed,Thu,Fri,Sat').split(',').map(s => s.trim());
const MAX_CONCURRENT = Number(E.MAX_CONCURRENT || 3);

const db = mysql.createPool({ host: E.DB_HOST, user: E.DB_USER, password: E.DB_PASS, database: E.DB_NAME, dateStrings: true });

// ---------- time (local TZ, stored as 'YYYY-MM-DD HH:MM:SS') ----------
const nowLocal = (d = new Date()) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short'
  }).formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, weekday: p.weekday };
};
const stamp = (d = new Date()) => { const n = nowLocal(d); return `${n.date} ${n.time}:00`; };
const inMinutes = m => stamp(new Date(Date.now() + m * 60e3));
const inCallingHours = () => { const n = nowLocal(); return CALL_DAYS.includes(n.weekday) && n.time >= CALL_START && n.time < CALL_END; };
const normPhone = p => { const d = String(p || '').replace(/[^\d+]/g, ''); return /^\d{10}$/.test(d) ? `+91${d}` : d.startsWith('+') ? d : `+${d}`; };

// ---------- Twilio + WhatsApp ----------
const twilio = (p, params) => fetch(`https://api.twilio.com/2010-04-01/Accounts/${E.TWILIO_SID}/${p}`, {
  method: 'POST', body: new URLSearchParams(params),
  headers: { Authorization: 'Basic ' + Buffer.from(`${E.TWILIO_SID}:${E.TWILIO_TOKEN}`).toString('base64') }
}).then(r => r.json());

async function notifyOwner(text) {
  if (!E.WA_TO || !E.WA_TOKEN) return;
  const body = E.WA_TEMPLATE
    ? { messaging_product: 'whatsapp', to: E.WA_TO, type: 'template', template: { name: E.WA_TEMPLATE, language: { code: E.WA_LANG || 'en' },
        components: [{ type: 'body', parameters: [{ type: 'text', text: text.replace(/\s*\n+\s*/g, ' | ').slice(0, 900) }] }] } }
    : { messaging_product: 'whatsapp', to: E.WA_TO, type: 'text', text: { body: text } };
  const r = await fetch(`https://graph.facebook.com/${E.WA_API_VER || 'v23.0'}/${E.WA_PHONE_ID}/messages`, {
    method: 'POST', headers: { Authorization: `Bearer ${E.WA_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) console.error('WhatsApp:', await r.text());
}

// ---------- dialer ----------
async function startCall(lead) {
  const [c] = await db.query('INSERT INTO calls (lead_id, attempt, status, started_at) VALUES (?,?,?,?)',
    [lead.id, lead.attempts + 1, 'dialing', stamp()]);
  await db.query('UPDATE leads SET in_call=1, attempts=attempts+1, call_started_at=? WHERE id=?', [stamp(), lead.id]);
  const params = {
    To: lead.phone, From: E.TWILIO_NUMBER, Timeout: '25',
    Url: `https://${HOST}/twiml?call=${c.insertId}`,
    StatusCallback: `https://${HOST}/call-status?call=${c.insertId}`, StatusCallbackEvent: 'completed'
  };
  if (E.AMD !== 'off') params.MachineDetection = 'Enable';
  const r = await twilio('Calls.json', params);
  if (r.sid) return db.query('UPDATE calls SET twilio_sid=? WHERE id=?', [r.sid, c.insertId]);
  console.error(`Call to lead #${lead.id} failed:`, r.message);
  await db.query("UPDATE calls SET status='failed', notes=? WHERE id=?", [String(r.message).slice(0, 500), c.insertId]);
  await finalize(c.insertId);
}

// decide what happens to the lead after a call
async function finalize(callId) {
  const [[call]] = await db.query('SELECT * FROM calls WHERE id=?', [callId]);
  const [[lead]] = await db.query('SELECT * FROM leads WHERE id=?', [call.lead_id]);
  const outcome = call.outcome || ({ completed: 'no_outcome', busy: 'busy', 'no-answer': 'no_answer' }[call.status] || 'failed');
  let status, next = null;

  if (outcome === 'interested') status = 'interested';
  else if (['not_interested', 'wrong_number', 'do_not_call'].includes(outcome)) status = 'closed';
  else if (lead.attempts >= MAX_ATTEMPTS) status = 'exhausted';
  else if (outcome === 'callback' && call.callback_at) { status = 'follow_up'; next = call.callback_at; }
  else { status = 'follow_up'; next = inMinutes(FOLLOWUP_GAPS[lead.attempts - 1] ?? FOLLOWUP_GAPS.at(-1)); }

  await db.query('UPDATE leads SET in_call=0, status=?, next_call_at=?, last_outcome=? WHERE id=?', [status, next, outcome, lead.id]);
  console.log(`Lead #${lead.id} call ${call.attempt}: ${outcome} -> ${status}${next ? ' @ ' + next : ''}`);

  if (status === 'interested' || outcome === 'callback')
    notifyOwner(`🔥 Lead ${status === 'interested' ? 'INTERESTED' : 'wants callback'}: ${lead.name || ''} ${lead.phone}\n${call.notes || ''}${call.callback_at ? '\nCallback: ' + call.callback_at : ''}`)
      .catch(e => console.error('Notify:', e.message));
}

let busy = false;
async function tick() {
  if (busy) return; busy = true;
  try {
    // free leads stuck "in call" (lost status callback)
    await db.query('UPDATE leads SET in_call=0 WHERE in_call=1 AND call_started_at < ?', [inMinutes(-20)]);
    if (!inCallingHours()) return;
    const [[{ active }]] = await db.query('SELECT COUNT(*) active FROM leads WHERE in_call=1');
    const free = MAX_CONCURRENT - active;
    if (free <= 0) return;
    const [due] = await db.query(
      "SELECT * FROM leads WHERE status IN ('new','follow_up') AND in_call=0 AND next_call_at <= ? ORDER BY status='new' DESC, next_call_at LIMIT ?",
      [stamp(), free]);
    for (const lead of due) await startCall(lead).catch(e => console.error('Dial:', e.message));
  } catch (e) { console.error('Tick:', e.message); }
  finally { busy = false; }
}

// ---------- AI ----------
const tools = [
  { type: 'function', name: 'log_outcome', description: 'Record the result of this call. Call it once you know the outcome, before ending.',
    parameters: { type: 'object', properties: {
      outcome: { type: 'string', enum: ['interested', 'callback', 'not_interested', 'wrong_number', 'do_not_call'] },
      notes: { type: 'string', description: 'Short summary: needs, budget, objections, next step' },
      callback_at: { type: 'string', description: 'YYYY-MM-DD HH:MM if they asked to be called back' }
    }, required: ['outcome', 'notes'] } },
  { type: 'function', name: 'end_call', description: 'Hang up after saying goodbye.', parameters: { type: 'object', properties: {} } }
];

const prompt = (lead, history) => {
  const n = nowLocal();
  return `You are a friendly sales caller for ${E.BRAND_NAME || 'our company'}, calling a lead who enquired.
Product/offer: ${E.PRODUCT_INFO || 'n/a'}
Goal of the call: ${E.CALL_GOAL || 'understand their need and get them interested in a demo/visit'}
Now: ${n.weekday} ${n.date} ${n.time} (${TZ}).
Lead: ${lead.name || 'unknown'} | source: ${lead.source || 'n/a'} | notes: ${lead.notes || 'none'} | this is call #${lead.attempts}.
Previous calls: ${history || 'none'}
Rules:
- Open with: your name is ${E.AGENT_NAME || 'Priya'} from ${E.BRAND_NAME || 'our company'}, calling about their enquiry; ask if it's a good time.
- Speak the lead's language (Hindi, English, Hinglish). Short sentences, natural, not pushy. Listen more than you talk.
- Ask 2-3 questions to understand their need, then pitch only what fits. Handle objections honestly. Never invent prices or offers.
- If busy: ask for a good time, log outcome "callback" with callback_at.
- If not interested or asks not to be called: apologise, log "not_interested" or "do_not_call", end politely.
- If asked whether you are a human or AI, say honestly you are an AI assistant for ${E.BRAND_NAME || 'the company'}.
- Always call log_outcome before ending, then say goodbye and call end_call.`;
};

// ---------- server ----------
const app = Fastify({ logger: false });
await app.register(formbody);
await app.register(websocket);
const auth = (req, res) => { if (!E.API_KEY || req.headers['x-api-key'] !== E.API_KEY) { res.code(401).send({ error: 'unauthorized' }); return false; } return true; };

app.get('/', async () => ({ ok: true }));

// New lead (website form, Zapier, Facebook lead ads...) -> called within the minute
app.post('/leads', async (req, res) => {
  if (!auth(req, res)) return;
  const { name = '', phone, source = '', notes = '' } = req.body || {};
  if (!phone) return res.code(400).send({ error: 'phone required' });
  const p = normPhone(phone);
  const [[old]] = await db.query('SELECT id, status FROM leads WHERE phone=?', [p]);
  if (old) return { id: old.id, status: old.status, duplicate: true };
  const [r] = await db.query("INSERT INTO leads (name, phone, source, notes, status, next_call_at) VALUES (?,?,?,?, 'new', ?)",
    [name, p, source, notes, stamp()]);
  tick();
  return { id: r.insertId, status: 'new' };
});

app.get('/leads', async (req, res) => {
  if (!auth(req, res)) return;
  const [rows] = req.query.status
    ? await db.query('SELECT * FROM leads WHERE status=? ORDER BY id DESC LIMIT 500', [req.query.status])
    : await db.query('SELECT * FROM leads ORDER BY id DESC LIMIT 500');
  return rows;
});

app.get('/leads/:id/calls', async (req, res) => {
  if (!auth(req, res)) return;
  const [rows] = await db.query('SELECT * FROM calls WHERE lead_id=? ORDER BY id', [req.params.id]);
  return rows;
});

app.get('/calls', async (req, res) => {
  if (!auth(req, res)) return;
  const [rows] = await db.query('SELECT c.*, l.name, l.phone FROM calls c JOIN leads l ON l.id=c.lead_id ORDER BY c.id DESC LIMIT 200');
  return rows;
});

// Twilio: call answered -> voicemail? hang up : connect AI
app.all('/twiml', async (req, res) => {
  const callId = Number(req.query.call);
  const by = req.body?.AnsweredBy || '';
  if (by.startsWith('machine') || by === 'fax') {
    await db.query("UPDATE calls SET outcome='voicemail' WHERE id=?", [callId]);
    return res.type('text/xml').send('<Response><Hangup/></Response>');
  }
  res.type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<Response><Connect><Stream url="wss://${HOST}/media-stream"><Parameter name="call" value="${callId}"/></Stream></Connect></Response>`);
});

// Twilio: call finished
app.post('/call-status', async (req, res) => {
  res.send('ok');
  const callId = Number(req.query.call);
  await db.query('UPDATE calls SET status=?, duration_sec=? WHERE id=?', [req.body.CallStatus, Number(req.body.CallDuration || 0), callId]);
  setTimeout(() => finalize(callId).catch(e => console.error('Finalize:', e.message)), 3000); // let transcript save first
});

app.register(async f => {
  f.get('/media-stream', { websocket: true }, tw => {
    let sid = null, callSid = null, callId = null, lead = null, aiReady = false, started = false, saved = false, result = null;
    const transcript = [];
    const ai = new WebSocket(`wss://api.openai.com/v1/realtime?model=${E.OPENAI_MODEL || 'gpt-realtime'}`,
      { headers: { Authorization: `Bearer ${E.OPENAI_API_KEY}` } });
    const toAI = o => ai.readyState === WebSocket.OPEN && ai.send(JSON.stringify(o));
    const toTw = o => tw.readyState === WebSocket.OPEN && tw.send(JSON.stringify(o));

    const init = async () => {
      if (!aiReady || !started || lead) return;
      const [[c]] = await db.query('SELECT * FROM calls WHERE id=?', [callId]);
      [[lead]] = await db.query('SELECT * FROM leads WHERE id=?', [c.lead_id]);
      const [prev] = await db.query("SELECT attempt, status, outcome, notes FROM calls WHERE lead_id=? AND id<>? ORDER BY id", [lead.id, callId]);
      const history = prev.map(p => `#${p.attempt}: ${p.outcome || p.status}${p.notes ? ' - ' + p.notes : ''}`).join('; ');
      toAI({ type: 'session.update', session: {
        type: 'realtime', model: E.OPENAI_MODEL || 'gpt-realtime', output_modalities: ['audio'],
        instructions: prompt(lead, history), tools, tool_choice: 'auto',
        audio: {
          input: { format: { type: 'audio/pcmu' }, turn_detection: { type: 'server_vad' }, transcription: { model: 'gpt-4o-mini-transcribe' } },
          output: { format: { type: 'audio/pcmu' }, voice: E.VOICE || 'marin' }
        }
      } });
      toAI({ type: 'response.create' }); // AI speaks first
    };

    const save = async () => {
      if (saved || !callId) return; saved = true;
      try { ai.close(); } catch {}
      await db.query('UPDATE calls SET transcript=?, outcome=COALESCE(?, outcome), notes=COALESCE(?, notes), callback_at=? WHERE id=?',
        [transcript.join('\n'), result?.outcome || null, result?.notes || null,
         /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(result?.callback_at || '') ? `${result.callback_at}:00` : null, callId]);
    };

    ai.on('open', () => { aiReady = true; init().catch(e => console.error('Init:', e.message)); });
    ai.on('message', async raw => {
      const m = JSON.parse(raw);
      switch (m.type) {
        case 'response.output_audio.delta':
        case 'response.audio.delta':
          if (sid) toTw({ event: 'media', streamSid: sid, media: { payload: m.delta } });
          break;
        case 'input_audio_buffer.speech_started':
          if (sid) toTw({ event: 'clear', streamSid: sid });
          toAI({ type: 'response.cancel' });
          break;
        case 'conversation.item.input_audio_transcription.completed':
          if (m.transcript?.trim()) transcript.push(`Lead: ${m.transcript.trim()}`);
          break;
        case 'response.output_audio_transcript.done':
        case 'response.audio_transcript.done':
          if (m.transcript?.trim()) transcript.push(`AI: ${m.transcript.trim()}`);
          break;
        case 'response.function_call_arguments.done': {
          let out = { ok: true };
          if (m.name === 'log_outcome') { try { result = JSON.parse(m.arguments || '{}'); } catch { out = { error: 'bad json' }; } }
          if (m.name === 'end_call') setTimeout(() => callSid && twilio(`Calls/${callSid}.json`, { Status: 'completed' }), 4000);
          toAI({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: m.call_id, output: JSON.stringify(out) } });
          if (m.name !== 'end_call') toAI({ type: 'response.create' });
          break;
        }
        case 'error':
          if (m.error?.code !== 'response_cancel_not_active') console.error('OpenAI:', m.error);
      }
    });
    ai.on('error', e => console.error('OpenAI WS:', e.message));

    tw.on('message', raw => {
      const m = JSON.parse(raw);
      if (m.event === 'start') {
        sid = m.start.streamSid; callSid = m.start.callSid; callId = Number(m.start.customParameters?.call); started = true;
        init().catch(e => console.error('Init:', e.message));
      } else if (m.event === 'media') toAI({ type: 'input_audio_buffer.append', audio: m.media.payload });
      else if (m.event === 'stop') save();
    });
    tw.on('close', save);
  });
});

await app.listen({ port: Number(E.PORT || 5080), host: '0.0.0.0' });
console.log(`Sales agent on :${E.PORT || 5080}`);
setInterval(tick, 30_000); tick();
