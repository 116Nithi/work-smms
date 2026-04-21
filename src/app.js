require('dotenv').config();
const express = require('express');
const line = require('@line/bot-sdk');
const mysql = require('mysql2/promise');
const cors = require('cors');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const lineClient = new line.messagingApi.MessagingApiClient({
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
});

const chatHistory = new Map();

async function askOllama(userId, message) {
  try {
    if (!chatHistory.has(userId)) chatHistory.set(userId, []);
    const history = chatHistory.get(userId);
    history.push({ role: 'user', content: message });

    const ollamaUrl = process.env.OLLAMA_URL || 'http://host.docker.internal:11434';
    const model = process.env.OLLAMA_MODEL || 'llama3.2';

    const res = await fetch(`${ollamaUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: 'system',
            content: `คุณคือตัวแทนฝ่ายขายและให้คำแนะนำแอร์ DAIKIN ชื่อว่า "แอร์ดาอิ"
                มีหน้าที่:
                - แนะนำสินค้าแอร์ DAIKIN ทุกรุ่น
                - บอกราคาและโปรโมชั่น
                - แนะนำขนาด BTU ที่เหมาะกับห้อง
                - รับนัดช่างติดตั้ง
                - ตอบเป็นภาษาไทย สุภาพ และเป็นมิตร
                - ถ้าไม่รู้ข้อมูล ให้บอกว่าจะให้ทีมงานติดต่อกลับ`
          },
          ...history
        ],
        stream: false
      })
    });

    const data = await res.json();
    console.log('Ollama response:', JSON.stringify(data).substring(0, 200));

    const reply = data.message?.content;
    if (!reply) throw new Error(data.error || 'No reply from Ollama');

    history.push({ role: 'assistant', content: reply });
    if (history.length > 20) history.splice(0, 2);

    return reply;
  } catch (e) {
    console.error('Ollama error:', e.message);
    return 'ขออภัยครับ เกิดข้อผิดพลาด: ' + e.message;
  }
}

let db;
async function connectDB() {
  try {
    db = await mysql.createPool({
      host: process.env.DB_HOST || 'mysql',
      user: process.env.DB_USER || 'linebot',
      password: process.env.DB_PASSWORD || 'linebot_pass',
      database: process.env.DB_NAME || 'linebot_db',
      waitForConnections: true,
      connectionLimit: 10,
    });
    await db.execute(`
      CREATE TABLE IF NOT EXISTS messages (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id VARCHAR(255) NOT NULL,
        display_name VARCHAR(255),
        message TEXT NOT NULL,
        reply TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    console.log('✅ Database connected');
  } catch (err) {
    console.error('❌ Database error:', err.message);
  }
}

app.use(cors());
app.use(express.static(path.join(__dirname, '../public')));

app.post('/webhook', express.json(), async (req, res) => {
  res.status(200).end();
  const events = req.body?.events;
  if (!events || events.length === 0) return;
  for (const event of events) {
    if (event.type === 'message' && event.message.type === 'text') {
      const userId = event.source.userId;
      const userMessage = event.message.text;
      let displayName = 'Unknown';
      try { const profile = await lineClient.getProfile(userId); displayName = profile.displayName; } catch (e) { }
      const reply = await askOllama(userId, userMessage);
      try { await db.execute('INSERT INTO messages (user_id, display_name, message, reply) VALUES (?, ?, ?, ?)', [userId, displayName, userMessage, reply]); } catch (e) { }
      try { await lineClient.replyMessage({ replyToken: event.replyToken, messages: [{ type: 'text', text: reply }] }); } catch (e) { console.error('Reply error:', e.message); }
    }
  }
});

app.post('/api/chat', express.json(), async (req, res) => {
  const { message, userId } = req.body;
  if (!message) return res.status(400).json({ success: false, error: 'message is required' });
  const uid = userId || 'postman-user';
  const reply = await askOllama(uid, message);
  try { await db.execute('INSERT INTO messages (user_id, display_name, message, reply) VALUES (?, ?, ?, ?)', [uid, userId || 'Postman', message, reply]); } catch (e) { }
  res.json({ success: true, userId: uid, message, reply });
});

app.delete('/api/chat/:userId', (req, res) => {
  chatHistory.delete(req.params.userId);
  res.json({ success: true, message: `ล้างประวัติของ ${req.params.userId} แล้ว` });
});

app.get('/api/messages', async (req, res) => {
  try { const [rows] = await db.execute('SELECT * FROM messages ORDER BY created_at DESC LIMIT 100'); res.json(rows); } catch (e) { res.json([]); }
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', message: 'LINE Bot + Ollama is running! 🚀', model: process.env.OLLAMA_MODEL || 'llama3.2' });
});

app.listen(PORT, async () => {
  await connectDB();
  console.log(`🚀 Server running at http://localhost:${PORT}`);
});