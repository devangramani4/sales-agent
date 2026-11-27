# Sales Agent

AI sales caller that never lets a lead go cold:
- **Calls new leads within a minute** (during calling hours)
- **Follows up 5 times**: 1h, 4h, 1d, 2d, 3d after the previous call, or at the time the lead asks for
- **Logs every call**: status, duration, outcome, notes, full transcript
- Speaks Hindi / Hinglish / English, handles objections, hangs up on voicemail
- Stops when the lead is interested, not interested, or asks not to be called
- Optional WhatsApp alert to you for every hot lead

**Stack:** Node.js + Fastify, Twilio Voice (Media Streams), OpenAI Realtime, MySQL.

## Setup
1. `npm i`
2. Create a MySQL DB and import `schema.sql`
3. `cp .env.example .env` and fill in your values
4. Run it behind nginx with SSL (`PUBLIC_HOST` must serve HTTPS/WSS)
5. `pm2 start server.js --name sales-agent && pm2 save && pm2 startup`

## Add a lead (from your website form, Zapier, Facebook Lead Ads...)
```bash
curl -X POST https://HOST/leads -H "x-api-key: KEY" -H "content-type: application/json" \
  -d '{"name":"Rahul","phone":"9876543210","source":"website","notes":"asked about braces"}'
```
10-digit numbers get +91 automatically. Duplicate numbers are ignored.

## See results
```bash
curl -H "x-api-key: KEY" https://HOST/leads                    # all leads
curl -H "x-api-key: KEY" "https://HOST/leads?status=interested"
curl -H "x-api-key: KEY" https://HOST/leads/12/calls           # every call + transcript for a lead
curl -H "x-api-key: KEY" https://HOST/calls                    # latest 200 calls
```

## Lead lifecycle
`new` → call → `interested` ✅ | `closed` (not interested / wrong number / do-not-call) | `follow_up` → next call … → `exhausted` after 6 calls in total (the first call + 5 follow-ups)

## Compliance (India)
Only call people who enquired or gave consent. Keep calling hours reasonable (TRAI allows 9 AM–9 PM). Respect do-not-call requests; the agent closes those leads automatically.
