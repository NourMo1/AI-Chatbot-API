import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));

// تحميل .env محلياً فقط أثناء التطوير. في Render تُضبط متغيرات البيئة من لوحة التحكم مباشرة.
if (process.env.NODE_ENV !== 'production') {
  loadEnv(join(root, '.env'));
}

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.OPENROUTER_API_KEY;
const MODEL = process.env.OPENROUTER_MODEL || 'google/gemma-3-27b-it:free';
// السماح بضبط دومين محدد بدلاً من فتحه للجميع في الإنتاج.
const ALLOWED_ORIGIN = "*";

if (!API_KEY) {
  console.warn('تحذير: OPENROUTER_API_KEY غير مضبوط. اضبطه في متغيرات البيئة قبل التشغيل في الإنتاج.');
}

const descriptions = JSON.parse(await readFile(join(root, 'chat_material_descriptions.json'), 'utf8'));
const contents = JSON.parse(await readFile(join(root, 'chat_material_contents.json'), 'utf8'));
const validKeys = new Set(Object.keys(contents));

if (Object.keys(descriptions).length !== Object.keys(contents).length) {
  throw new Error('ملفا البيانات غير متطابقين.');
}

const routerSystemPrompt = `أنت وكيل استرجاع للوائح كلية الهندسة. لا تجب عن المستخدم مباشرة.
اختر فقط مفاتيح المواد الضرورية للإجابة عن آخر سؤال، بالاعتماد على فهرس المواد التالي.
استخدم سياق المحادثة لتفسير الضمائر والأسئلة التابعة. إذا لم يكن السؤال متعلقاً باللائحة، أعد قائمة مفاتيح فارغة.
لا تختر أكثر من 5 مواد. أعد JSON صالحاً فقط بلا Markdown بهذا الشكل:
{"keys":["اسم مفتاح مطابق تماماً"],"question_summary":"ملخص عربي موجز مكتفٍ بذاته للسؤال المطلوب"}

فهرس المواد:
${JSON.stringify(descriptions, null, 2)}`;

const answerSystemPrompt = `أنت مساعد شات بوت للائحة الداخلية لكلية الهندسة - جامعة كفر الشيخ.
أجب بالعامية المصرية الواضحة وبأسلوب محترم، واعتمد فقط على النصوص المسترجعة أدناه. لا تخمّن أي معلومة غير موجودة في النص.
إذا لم تكن النصوص كافية، فقل ذلك بوضوح. لا تذكر تفاصيل مرحلة الاسترجاع أو أسماء الملفات.

النصوص المسترجعة:
`;

function loadEnv(file) {
  try {
    const data = readFileSync(file, 'utf8');
    for (const line of data.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!match || line.trimStart().startsWith('#') || process.env[match[1]]) continue;
      process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function cleanHistory(history) {
  if (!Array.isArray(history)) return [];
  const messages = history
    .filter((item) => item && ['user', 'assistant'].includes(item.role) && typeof item.content === 'string')
    .map(({ role, content }) => ({ role, content: content.trim().slice(0, 4000) }))
    .filter((item) => item.content);

  let userMessages = 0;
  let start = messages.length;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'user') userMessages += 1;
    if (userMessages === 5) {
      start = index;
      break;
    }
  }
  return messages.slice(start);
}

function parseJsonReply(text) {
  const candidate = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('لم يُرجع النموذج JSON صالحاً في مرحلة الاختيار.');
  return JSON.parse(candidate.slice(start, end + 1));
}

async function askOpenRouter(messages, { json = false, maxTokens = 1000 } = {}) {
  if (!API_KEY) throw new Error('أضف OPENROUTER_API_KEY إلى متغيرات البيئة ثم أعد تشغيل الخادم.');

  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      'Content-Type': 'application/json',
      ...(process.env.APP_URL ? { 'HTTP-Referer': process.env.APP_URL } : {}),
      ...(process.env.APP_TITLE ? { 'X-OpenRouter-Title': process.env.APP_TITLE } : {})
    },
    body: JSON.stringify({
      model: MODEL,
      messages,
      reasoning: { enabled: false },
      temperature: json ? 0 : 0.25,
      max_tokens: maxTokens
    })
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.error?.message || `فشل OpenRouter (${response.status}).`);
  const choice = payload?.choices?.[0];
  const content = choice?.message?.content;
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.filter((part) => part?.type === 'text').map((part) => part.text).join('')
      : choice?.text;
  if (!text?.trim()) throw new Error('لم يُرجع النموذج نصاً كاملاً.');
  return text.trim();
}

async function chatOnce(message, history) {
  const phaseOneMessages = [
    { role: 'system', content: routerSystemPrompt },
    ...cleanHistory(history),
    { role: 'user', content: message }
  ];
  const phaseOne = parseJsonReply(await askOpenRouter(phaseOneMessages, { json: true, maxTokens: 700 }));
  const keys = [...new Set(Array.isArray(phaseOne.keys) ? phaseOne.keys : [])]
    .filter((key) => typeof key === 'string' && validKeys.has(key))
    .slice(0, 5);
  const summary = typeof phaseOne.question_summary === 'string' && phaseOne.question_summary.trim()
    ? phaseOne.question_summary.trim().slice(0, 2000)
    : message;

  if (keys.length === 0) {
    return {
      answer: 'سؤالك لا يبدو متعلقاً باللائحة المتاحة لدي. يمكنك سؤالي عن الدراسة والتسجيل والامتحانات والتخرج في كلية الهندسة.',
      selectedKeys: [],
      questionSummary: summary
    };
  }

  const retrievedMaterials = keys.map((key) => `## ${key}\n${contents[key]}`).join('\n\n');
  const answer = await askOpenRouter([
    { role: 'system', content: answerSystemPrompt + retrievedMaterials },
    { role: 'user', content: `خلاصة السؤال المطلوب الإجابة عنه:\n${summary}` }
  ], { maxTokens: 1500 });

  return { answer, selectedKeys: keys, questionSummary: summary };
}

async function chat(message, history) {
  let lastError;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      return await chatOnce(message, history);
    } catch (error) {
      lastError = error;
      console.error(`Chat attempt ${attempt}/5 failed:`, error);
    }
  }
  console.error('All chat attempts failed:', lastError);
  throw new Error('تعذر تحليل السؤال، حاول إرساله مرة أخرى.');
}

function sendJson(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  response.end(JSON.stringify(body));
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 100_000) throw new Error('حجم الطلب أكبر من المسموح به.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

const server = http.createServer(async (request, response) => {
  try {
    if (request.method === "OPTIONS") {
      response.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400",
      });
      return response.end();
    }

    const url = new URL(request.url, `http://${request.headers.host}`);

    if (
      request.method === "GET" &&
      (url.pathname === "/" || url.pathname === "/health")
    ) {
      return sendJson(response, 200, { status: "ok" });
    }

    if (request.method === "POST" && url.pathname === "/api/chat") {
      const body = await readBody(request);
      const message =
        typeof body.message === "string" ? body.message.trim() : "";
      if (!message)
        return sendJson(response, 400, { error: "اكتب رسالة أولاً." });
      return sendJson(
        response,
        200,
        await chat(message.slice(0, 5000), body.history),
      );
    }

    return sendJson(response, 404, { error: "غير موجود." });
  } catch (error) {
    console.error(error);
    sendJson(response, 500, {
      error: "تعذر تحليل السؤال، حاول إرساله مرة أخرى.",
    });
  }
});

server.listen(PORT, () => console.log(`API listening on port ${PORT}`));
