import React, { useState, useRef, useEffect } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import { doc, getDoc, setDoc, serverTimestamp } from 'firebase/firestore';
import { auth, db } from '../../services/firebase';

/**
 * AI exam import (teacher side only).
 * Photo or pasted text -> AI extracts questions -> teacher reviews/edits here
 * -> questions are appended to the existing exam builder and the exam is forced
 * to DRAFT. Nothing is ever published by this component.
 */

const KEY_STORAGE = 'mm_ai_import_gemini_key';
const TF_OPTIONS = ['صحيح (True)', 'خطأ (False)'];

const PROMPT = `You are extracting an exam from a paper exam (English-teaching exam; content may be English, Arabic, or both).
Return ONLY JSON: {"questions":[...]}.
Rules (accuracy is critical, this is a real exam):
- Copy question text and options EXACTLY as written, same language, same spelling and punctuation. Never fix, translate, rephrase or invent anything.
- Keep the original order of the questions.
- Do not include the question number ("1)", "Q2.") at the start of "question"; keep the number only if it is part of a sentence.
- If the exam has a reading passage (or a shared text/instruction block) that questions depend on, copy it in full into "passage" for EVERY question that belongs to it, even when the question itself does not mention the passage. Questions with no passage get "".
- Question "type" is one of: "mcq" (one correct option), "multi" (several correct options), "tf" (true/false), "short_answer" (fill in the blank / complete / one word or phrase), "essay" (written/free answer).
- "options": the answer choices in order, WITHOUT the leading letters/numbers like "a)" or "1.". Empty array for short_answer and essay. For tf use [].
- "correct": ONLY if the paper itself marks the right answer (ticked, circled, answer key). For mcq give the 0-based option index, for multi an array of 0-based indexes, for tf true or false, for short_answer the answer text. If the paper does not show the answer, use null. Do NOT guess or solve the question.
- "points": the marks written on the paper for that question, else null.
- Blanks in sentences: keep them as written (for example "____").
- If something is unreadable, keep what you can read and add "[unclear]" at that spot.
Each question object: {"type","passage","question","options","correct","points"}.`;

function extractJson(text) {
  if (!text) throw new Error('رد فاضي من الذكاء الاصطناعي');
  let t = String(text).trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try { return JSON.parse(t); } catch (_) { /* fall through */ }
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
  throw new Error('تعذر قراءة رد الذكاء الاصطناعي');
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}

// Downscale big phone photos so the request stays small, keep it sharp for OCR.
async function prepareImage(file) {
  const bmpUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = bmpUrl; });
    const max = 2200;
    const scale = Math.min(1, max / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const dataUrl = c.toDataURL('image/jpeg', 0.92);
    return { base64: dataUrl.split(',')[1], mime: 'image/jpeg', dataUrl };
  } catch (_) {
    return { base64: await fileToBase64(file), mime: file.type || 'image/jpeg', dataUrl: null };
  } finally { URL.revokeObjectURL(bmpUrl); }
}

async function pickGeminiModels(key) {
  const fallback = ['gemini-flash-latest', 'gemini-2.5-flash'];
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=${encodeURIComponent(key)}`);
    const data = await res.json().catch(() => ({}));
    if (res.status === 400 || res.status === 403) {
      throw new Error('مفتاح Gemini غير صحيح');
    }
    const names = (data.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => m.name.replace('models/', ''))
      .filter(n => /^gemini-[\d.]+-flash$/.test(n))
      .sort((x, y) => parseFloat(y.split('-')[1]) - parseFloat(x.split('-')[1]));
    const avail = new Set((data.models || []).map(m => m.name.replace('models/', '')));
    const preferred = ['gemini-3.5-flash', 'gemini-3-flash-preview', 'gemini-flash-latest', 'gemini-flash-lite-latest'].filter(n => avail.has(n));
    return [...new Set([...preferred, ...names, ...fallback])].slice(0, 6);
  } catch (e) {
    if (/مفتاح/.test(e.message)) throw e;
    return fallback;
  }
}

async function callGemini(key, parts) {
  const models = await pickGeminiModels(key);
  let lastErr = null;
  for (const model of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 40000);
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`, {
          method: 'POST',
          signal: ctl.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts }],
            generationConfig: { temperature: 0, responseMimeType: 'application/json' }
          })
        });
        clearTimeout(timer);
        const data = await res.json().catch(() => ({}));
        if (res.status === 429) { lastErr = new Error('وصلت للحد المجاني لجوجل حاليا، استنى دقيقة وجرب تاني'); break; }
        if (res.status === 503) { lastErr = new Error('سيرفر جوجل مشغول، جرب تاني بعد شوية'); await new Promise(r => setTimeout(r, 1500)); continue; }
        if (res.status === 400 || res.status === 403) {
          const m = data?.error?.message || '';
          if (/API key/i.test(m)) throw new Error('مفتاح Gemini غير صحيح');
          lastErr = new Error(m || 'طلب مرفوض');
          break;
        }
        if (!res.ok) { lastErr = new Error(data?.error?.message || `خطأ ${res.status}`); break; }
        const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
        return extractJson(text);
      } catch (e) {
        if (/مفتاح/.test(e.message)) throw e;
        lastErr = e;
        break;
      }
    }
  }
  throw lastErr || new Error('تعذر الاتصال بـ Gemini');
}

// No-key route: a deterministic parser (no AI, copies text verbatim, never guesses answers).
function ruleParse(input) {
  const AR = { 'أ': 0, 'ا': 0, 'ب': 1, 'ج': 2, 'د': 3 };
  const optRe = /(?:^|\s)\(?([a-hA-H]|[أابجد])[\).]\s*(?=\S)/g;
  const lines = String(input).replace(/\r/g, '').split('\n');
  const blocks = [];
  let cur = null;
  const qStart = /^\s*(?:Q(?:uestion)?\s*)?(\d{1,3})\s*[\).:\-–]\s*(.*)$/i;
  for (const ln of lines) {
    const m = ln.match(qStart);
    if (m) { cur = { text: m[2] }; blocks.push(cur); }
    else if (cur) cur.text += '\n' + ln;
  }
  return blocks.map(b => {
    let body = b.text.trim();
    let points = null; let answer = null;
    const pm = body.match(/\(?\s*(\d+(?:\.\d+)?)\s*(?:marks?|mark|pts?|points?|درجات?|درجة)\s*\)?/i);
    if (pm) { points = Number(pm[1]); body = body.replace(pm[0], ' ').trim(); }
    const am = body.match(/(?:^|\n)\s*(?:answer|ans|الإجابة|الاجابة)\s*[:：\-]\s*(.+)$/i);
    if (am) { answer = am[1].trim(); body = body.slice(0, am.index).trim(); }
    const marks = []; let m;
    optRe.lastIndex = 0;
    while ((m = optRe.exec(body))) marks.push({ idx: m.index, end: optRe.lastIndex, label: m[1] });
    let seq = marks.findIndex((x, i) => /^[aأا]$/i.test(x.label) && marks[i + 1] && /^[bب]$/i.test(marks[i + 1].label));
    let question = body, options = [];
    if (seq >= 0) {
      const ms = marks.slice(seq);
      question = body.slice(0, ms[0].idx).trim();
      options = ms.map((x, i) => body.slice(x.end, i + 1 < ms.length ? ms[i + 1].idx : undefined).trim().replace(/\s+/g, ' '));
    }
    let type = 'essay', correct = null;
    if (options.length >= 2) type = 'mcq';
    else if (/true\s*(or|\/)\s*false|صح\s*(أو|او|\/)\s*خطأ|صواب\s*(أو|او)\s*خطأ/i.test(question)) type = 'tf';
    else if (/_{2,}|\.{4,}|…{2,}|\[\s*\]/.test(question)) type = 'short_answer';
    if (answer) {
      if (type === 'mcq') {
        const l = answer.replace(/[^a-hأابجد]/gi, '')[0];
        if (l) correct = AR[l] !== undefined ? AR[l] : l.toLowerCase().charCodeAt(0) - 97;
      } else if (type === 'tf') correct = /^(t|true|صح|صواب)/i.test(answer);
      else correct = answer;
    }
    return { type, passage: '', question: question.replace(/[ \t]+/g, ' ').trim(), options: type === 'mcq' ? options : [], correct, points };
  }).filter(q => q.question);
}

async function callKeyless(text) {
  const qs = ruleParse(text);
  if (!qs.length) throw new Error('ما قدرتش أفهم ترتيب الأسئلة. اكتب كل سؤال برقم (1) أو Q1) ، أو حط مفتاح Gemini المجاني.');
  return { questions: qs };
}

let tessPromise = null;
function loadTesseract() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!tessPromise) {
    tessPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
      s.onload = () => resolve(window.Tesseract);
      s.onerror = () => { tessPromise = null; reject(new Error('تعذر تحميل قارئ الصور')); };
      document.head.appendChild(s);
    });
  }
  return tessPromise;
}

async function ocrImage(dataUrlOrFile, onProgress) {
  const T = await loadTesseract();
  const r = await T.recognize(dataUrlOrFile, 'eng+ara', {
    logger: m => { if (m.status === 'recognizing text') onProgress?.(Math.round(m.progress * 100)); }
  });
  return r.data.text;
}

function normalize(raw) {
  const list = Array.isArray(raw?.questions) ? raw.questions : (Array.isArray(raw) ? raw : []);
  return list.map((q, i) => {
    let type = ['mcq', 'multi', 'tf', 'short_answer', 'essay'].includes(q.type) ? q.type : 'mcq';
    let options = Array.isArray(q.options) ? q.options.map(o => String(o ?? '')) : [];
    if (type === 'tf') options = TF_OPTIONS;
    if ((type === 'mcq' || type === 'multi') && options.length < 2) type = 'short_answer';
    let correct = q.correct;
    let answerKnown = correct !== null && correct !== undefined && correct !== '';
    if (type === 'tf') {
      if (typeof correct === 'string') correct = /^(t|true|صح|صحيح)/i.test(correct.trim());
      correct = answerKnown ? (correct ? 0 : 1) : 0;
    } else if (type === 'mcq') {
      correct = answerKnown ? Number(Array.isArray(correct) ? correct[0] : correct) : 0;
      if (!(correct >= 0 && correct < options.length)) { answerKnown = false; correct = 0; }
    } else if (type === 'multi') {
      correct = answerKnown ? [].concat(correct).map(Number).filter(n => n >= 0 && n < options.length) : [];
      if (!correct.length) answerKnown = false;
    } else if (type === 'short_answer') {
      correct = answerKnown ? String(correct) : '';
    } else { correct = ''; answerKnown = true; }
    const pts = Number(q.points);
    return {
      _k: `ai-${Date.now()}-${i}`,
      type,
      passage: q.passage ? String(q.passage) : '',
      question: String(q.question || ''),
      options,
      correct,
      answerKnown,
      points: pts > 0 ? pts : (type === 'essay' || type === 'short_answer' ? 5 : 2)
    };
  });
}

function toBuilderQuestion(q) {
  const text = q.passage ? `${q.passage}\n\n${q.question}` : q.question;
  const isOpt = q.type === 'mcq' || q.type === 'multi';
  return {
    id: `q-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
    type: q.type,
    question: text,
    questionImage: '',
    options: q.options,
    optionImages: isOpt ? q.options.map(() => '') : [],
    correctAnswer: q.correct,
    modelAnswer: q.type === 'short_answer' ? q.correct : '',
    points: Number(q.points) || 1,
    explanation: ''
  };
}

const box = { background: 'var(--bg-subtle)', padding: '1.25rem', borderRadius: '12px', border: '2px dashed var(--accent-500, #8b5cf6)', marginTop: '0.5rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' };

export default function AIExamImport({ onImport, mode: addMode = 'manual', onModeChange }) {
  const open = addMode === 'ai';
  const setOpen = (v) => onModeChange && onModeChange(v ? 'ai' : 'manual');
  const [mode, setMode] = useState('text');
  const [text, setText] = useState('');
  const [images, setImages] = useState([]); // {file, preview, base64, mime, dataUrl}
  const [key, setKey] = useState(() => { try { return localStorage.getItem(KEY_STORAGE) || ''; } catch (_) { return ''; } });
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [items, setItems] = useState(null);
  const [ocrText, setOcrText] = useState('');
  const fileRef = useRef(null);

  const [keySync, setKeySync] = useState(''); // '' | 'synced' (stored on the teacher account)
  const [keySaved, setKeySaved] = useState(() => { try { return !!(localStorage.getItem(KEY_STORAGE) || '').trim(); } catch (_) { return false; } });
  const [keyEditing, setKeyEditing] = useState(false);
  const [keyDraft, setKeyDraft] = useState('');
  const [keySaving, setKeySaving] = useState(false);
  const [keyMsg, setKeyMsg] = useState('');
  // Teacher-only Firestore doc teacherPrivate/geminiConfig (rules: isTeacher() only). Silent no-op when not Google-logged-in as teacher.
  useEffect(() => {
    let off = () => {};
    try {
      off = onAuthStateChanged(auth, async (u) => {
        if (!u) return;
        try {
          const snap = await getDoc(doc(db, 'teacherPrivate', 'geminiConfig'));
          const remote = snap.exists() ? (snap.data().key || '') : '';
          let local = '';
          try { local = localStorage.getItem(KEY_STORAGE) || ''; } catch (_) { /* ignore */ }
          if (remote && !local) { setKey(remote); try { localStorage.setItem(KEY_STORAGE, remote); } catch (_) { /* ignore */ } setKeySync('synced'); setKeySaved(true); }
          else if (remote && remote === local) { setKeySync('synced'); setKeySaved(true); }
          else if (local && !remote) { await setDoc(doc(db, 'teacherPrivate', 'geminiConfig'), { key: local, updatedAt: serverTimestamp() }); setKeySync('synced'); }
        } catch (_) { /* not a teacher account or rules not updated: keep using the local key box */ }
      });
    } catch (_) { /* ignore */ }
    return () => { try { off(); } catch (_) { /* ignore */ } };
  }, []);
  // Explicit save only: the box never shows the stored key again after it is saved.
  const saveKey = async () => {
    const k = keyDraft.trim();
    if (k.length < 20) { setKeyMsg('المفتاح قصير أوي. انسخه كامل من AI Studio (بيبدأ بـ AIza).'); return; }
    setKeySaving(true); setKeyMsg('');
    setKey(k);
    try { localStorage.setItem(KEY_STORAGE, k); } catch (_) { /* ignore */ }
    if (auth.currentUser) {
      try { await setDoc(doc(db, 'teacherPrivate', 'geminiConfig'), { key: k, updatedAt: serverTimestamp() }); setKeySync('synced'); } catch (_) { /* local only */ }
    }
    setKeySaving(false); setKeyDraft(''); setKeyEditing(false); setKeySaved(true);
  };

  const onFiles = async (e) => {
    const files = Array.from(e.target.files || []).slice(0, 6);
    const out = [];
    for (const f of files) {
      const p = await prepareImage(f);
      out.push({ file: f, preview: p.dataUrl || URL.createObjectURL(f), ...p });
    }
    setImages(out);
  };

  const run = async () => {
    setError(''); setItems(null);
    try {
      let raw;
      if (mode === 'text') {
        if (!text.trim()) throw new Error('الصق نص الامتحان الأول');
        setBusy('جاري قراءة الامتحان...');
        raw = key.trim()
          ? await callGemini(key.trim(), [{ text: PROMPT + '\n\nEXAM TEXT:\n\n' + text }])
          : await callKeyless(text);
      } else {
        if (!images.length) throw new Error('ارفع صورة الامتحان الأول');
        if (key.trim()) {
          setBusy('الذكاء الاصطناعي بيقرا الصورة...');
          const parts = [{ text: PROMPT }, ...images.map(im => ({ inline_data: { mime_type: im.mime, data: im.base64 } }))];
          raw = await callGemini(key.trim(), parts);
        } else {
          let all = '';
          for (let i = 0; i < images.length; i++) {
            setBusy(`قراءة الصورة ${i + 1}/${images.length}... 0%`);
            all += (await ocrImage(images[i].dataUrl || images[i].file, p => setBusy(`قراءة الصورة ${i + 1}/${images.length}... ${p}%`))) + '\n\n';
          }
          // Keyless OCR is not exact: hand the text to the teacher to fix before parsing.
          setText(all.trim()); setMode('text'); setImages([]);
          setError('اتقرا النص من الصورة. راجعه وصحح أي غلط (أرقام الأسئلة Q1) وحروف الاختيارات a) b) c) d)) وبعدين اضغط استخرج. المفتاح المجاني من Gemini بيقرا الصورة بدقة أعلى بكتير.');
          return;
        }
      }
      const norm = normalize(raw);
      if (!norm.length) throw new Error('ما لقيتش أسئلة في المدخل ده');
      setItems(norm);
    } catch (e) {
      setError(e.message || 'حصل خطأ');
    } finally { setBusy(''); }
  };

  const upd = (k, patch) => setItems(prev => prev.map(q => q._k === k ? { ...q, ...patch } : q));
  const missing = (items || []).filter(q => !q.answerKnown).length;

  const confirm = () => {
    const ready = items.map(toBuilderQuestion);
    onImport(ready);
    setItems(null); setText(''); setImages([]); setOcrText('');
  };

  const switchBar = (
    <div data-testid="exam-add-mode" style={{ display: 'flex', gap: 6, marginTop: '0.5rem', padding: 4, background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: 12, flexWrap: 'wrap' }}>
      <button type="button" data-testid="mode-manual" className={`btn btn-sm ${!open ? 'btn-primary' : 'btn-ghost'}`} style={{ flex: 1, fontWeight: 800 }} onClick={() => setOpen(false)}>
        ✍️ إضافة الأسئلة يدويا
      </button>
      <button type="button" data-testid="ai-import-open" className={`btn btn-sm ${open ? 'btn-primary' : 'btn-ghost'}`} style={{ flex: 1, fontWeight: 800 }} onClick={() => setOpen(true)}>
        ✨ استيراد الامتحان بالذكاء الاصطناعي (صورة أو نص)
      </button>
    </div>
  );

  if (!open) return switchBar;

  return (
    <>
    {switchBar}
    <div style={box} data-testid="ai-import-panel" dir="rtl">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <h4 style={{ margin: 0, fontSize: '1rem', fontWeight: 800 }}>✨ استيراد امتحان بالذكاء الاصطناعي</h4>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(false)}>الرجوع للإضافة اليدوية</button>
      </div>
      <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--text-muted)' }}>
        الأسئلة بتتضاف كـ <b>مسودة</b> وبتراجعها وتعدلها قبل ما حاجة تظهر للطلاب. الذكاء الاصطناعي ممكن يغلط، راجع كل سؤال.
      </p>

      {!items && (
        <>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className={`btn btn-sm ${mode === 'text' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setMode('text')}>📝 لصق نص</button>
            <button type="button" className={`btn btn-sm ${mode === 'photo' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setMode('photo')}>📷 صورة ورقة الامتحان</button>
          </div>

          {mode === 'text' ? (
            <textarea data-testid="ai-import-text" className="input-control" style={{ minHeight: 160, width: '100%', direction: 'ltr' }} value={text} onChange={e => setText(e.target.value)} placeholder="الصق الامتحان كله هنا..." />
          ) : (
            <div>
              <input ref={fileRef} data-testid="ai-import-file" type="file" accept="image/*" multiple onChange={onFiles} />
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
                {images.map((im, i) => <img key={i} src={im.preview} alt="" style={{ height: 90, borderRadius: 8, border: '1px solid var(--border-subtle)' }} />)}
              </div>
              <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', margin: '6px 0 0' }}>تقدر ترفع لحد 6 صور (صفحات الامتحان بالترتيب). صور واضحة ومضيئة بتدي دقة أعلى.</p>
            </div>
          )}

          <details style={{ fontSize: '0.8rem' }}>
            <summary style={{ cursor: 'pointer', fontWeight: 700 }}>🔑 مفتاح Gemini المجاني (يرفع الدقة جدا، خصوصا للصور)</summary>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
              {keySaved && !keyEditing ? (
                <>
                  <div data-testid="ai-import-key-saved" style={{ fontSize: '0.82rem', color: '#15803d', fontWeight: 700 }}>✅ المفتاح محفوظ{keySync === 'synced' ? ' على حساب المدرس (مقفول عليه فقط)' : ' على الجهاز ده'}. مش هيظهر تاني حفاظا عليه.</div>
                  <button type="button" data-testid="ai-import-key-replace" className="btn btn-ghost btn-sm" style={{ alignSelf: 'flex-start' }} onClick={() => { setKeyEditing(true); setKeyDraft(''); setKeyMsg(''); }}>🔁 تغيير المفتاح</button>
                </>
              ) : (
                <>
                  <input data-testid="ai-import-key" type="password" className="input-control" style={{ direction: 'ltr' }} value={keyDraft} onChange={e => setKeyDraft(e.target.value)} placeholder="AIza..." autoComplete="off" />
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button type="button" data-testid="ai-import-key-save" className="btn btn-primary btn-sm" disabled={keySaving || keyDraft.trim().length < 20} onClick={saveKey}>{keySaving ? 'جاري الحفظ...' : '💾 حفظ المفتاح'}</button>
                    {keySaved && <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setKeyEditing(false); setKeyDraft(''); setKeyMsg(''); }}>إلغاء</button>}
                  </div>
                  {keyMsg && <div data-testid="ai-import-key-msg" style={{ fontSize: '0.78rem', color: '#dc2626', fontWeight: 700 }}>{keyMsg}</div>}
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>بعد الحفظ الخانة بتختفي والمفتاح مش بيظهر تاني.</div>
                </>
              )}
              <span style={{ color: 'var(--text-muted)' }}>
                من <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">aistudio.google.com/apikey</a> (مجاني من غير كارت). بيتحفظ على جهازك، ولو داخل بحساب جوجل بتاع المدرس بيتحفظ كمان على حسابك وبيظهر تلقائي على أي جهاز تاني. من غير مفتاح: بيشتغل بمحلل داخل المتصفح (من غير ذكاء اصطناعي) للامتحانات المرقمة العادية، والصور بتتقرا بقارئ داخل المتصفح (أقل دقة، راجع كويس).
              </span>
            </div>
          </details>

          {error && <div data-testid="ai-import-error" style={{ color: '#dc2626', fontWeight: 700, fontSize: '0.85rem' }}>⚠️ {error}</div>}
          <button type="button" data-testid="ai-import-run" className="btn btn-primary" disabled={!!busy} onClick={run}>
            {busy || '🚀 استخرج الأسئلة'}
          </button>
        </>
      )}

      {items && (
        <>
          <div style={{ fontWeight: 800 }}>
            تم استخراج {items.length} سؤال. راجعهم وعدلهم:
            {missing > 0 && <span style={{ color: '#dc2626' }}> ({missing} سؤال محتاج تحدد إجابته الصح)</span>}
          </div>
          {ocrText && (
            <details style={{ fontSize: '0.78rem' }}>
              <summary style={{ cursor: 'pointer' }}>النص اللي اتقرا من الصورة (للمقارنة)</summary>
              <pre style={{ whiteSpace: 'pre-wrap', direction: 'ltr', maxHeight: 160, overflow: 'auto' }}>{ocrText}</pre>
            </details>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, maxHeight: 520, overflowY: 'auto' }}>
            {items.map((q, idx) => (
              <div key={q._k} data-testid="ai-import-item" style={{ background: 'var(--bg-surface)', border: `1.5px solid ${q.answerKnown ? 'var(--border-subtle)' : '#dc2626'}`, borderRadius: 10, padding: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  <b>س{idx + 1}</b>
                  <select className="input-control" style={{ width: 'auto' }} value={q.type} onChange={e => {
                    const t = e.target.value;
                    upd(q._k, { type: t, options: t === 'tf' ? TF_OPTIONS : (t === 'mcq' || t === 'multi') && q.options.length < 2 ? ['', '', '', ''] : q.options, correct: t === 'multi' ? [] : (t === 'short_answer' ? '' : 0), answerKnown: t === 'essay' || t === 'tf' });
                  }}>
                    <option value="mcq">اختيار من متعدد</option>
                    <option value="multi">أكثر من إجابة</option>
                    <option value="tf">صح/خطأ</option>
                    <option value="short_answer">إجابة قصيرة</option>
                    <option value="essay">مقالي</option>
                  </select>
                  <label style={{ fontSize: '0.78rem' }}>الدرجة <input type="number" min="0" className="input-control" style={{ width: 70, display: 'inline-block' }} value={q.points} onChange={e => upd(q._k, { points: e.target.value })} /></label>
                  <button type="button" className="btn btn-ghost btn-sm" style={{ color: '#dc2626' }} onClick={() => setItems(prev => prev.filter(x => x._k !== q._k))}>حذف 🗑️</button>
                </div>
                {q.passage && <textarea className="input-control" style={{ direction: 'ltr', minHeight: 60 }} value={q.passage} onChange={e => upd(q._k, { passage: e.target.value })} />}
                <textarea data-testid="ai-import-q" className="input-control" style={{ direction: 'auto', minHeight: 56 }} value={q.question} onChange={e => upd(q._k, { question: e.target.value })} />
                {(q.type === 'mcq' || q.type === 'multi') && q.options.map((o, oi) => (
                  <div key={oi} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <input type={q.type === 'mcq' ? 'radio' : 'checkbox'} name={`ans-${q._k}`}
                      checked={q.type === 'mcq' ? (q.answerKnown && q.correct === oi) : (q.correct || []).includes(oi)}
                      onChange={() => {
                        if (q.type === 'mcq') upd(q._k, { correct: oi, answerKnown: true });
                        else { const s = new Set(q.correct || []); s.has(oi) ? s.delete(oi) : s.add(oi); const arr = [...s].sort(); upd(q._k, { correct: arr, answerKnown: arr.length > 0 }); }
                      }} />
                    <input className="input-control" style={{ direction: 'auto' }} value={o} onChange={e => { const n = [...q.options]; n[oi] = e.target.value; upd(q._k, { options: n }); }} />
                  </div>
                ))}
                {q.type === 'tf' && (
                  <div style={{ display: 'flex', gap: 12 }}>
                    {TF_OPTIONS.map((o, oi) => <label key={oi}><input type="radio" name={`ans-${q._k}`} checked={q.answerKnown && q.correct === oi} onChange={() => upd(q._k, { correct: oi, answerKnown: true })} /> {o}</label>)}
                  </div>
                )}
                {q.type === 'short_answer' && (
                  <input className="input-control" style={{ direction: 'auto' }} placeholder="الإجابة الصحيحة (ممكن أكتر من إجابة بينهم /)" value={q.correct} onChange={e => upd(q._k, { correct: e.target.value, answerKnown: !!e.target.value.trim() })} />
                )}
                {!q.answerKnown && <span style={{ color: '#dc2626', fontSize: '0.78rem' }}>الإجابة الصح مش موجودة على الورقة، حددها بنفسك.</span>}
              </div>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" data-testid="ai-import-confirm" className="btn btn-primary" disabled={!items.length || missing > 0} title={missing > 0 ? "حدد الإجابة الصح لكل الأسئلة الأول" : ""} onClick={confirm}>
              {missing > 0 ? `حدد إجابة ${missing} سؤال الأول` : '✅ أضف الأسئلة للامتحان كمسودة'}
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => setItems(null)}>↩️ رجوع</button>
          </div>
        </>
      )}
    </div>
    </>
  );
}
