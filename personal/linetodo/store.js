/* store.js — Supabase 存储 + 客户端加密封装
 * 所有数据在浏览器端用 AES-GCM（PBKDF2 派生密钥）加密后，才写入 Supabase。
 * 因此 anon key 即使暴露，服务端也只存密文，无密码解不开。
 */
(function () {
  const cfg = window.LT_CONFIG;
  if (!cfg || !cfg.SUPABASE_URL || !cfg.SUPABASE_ANON_KEY) {
    console.error('[LT] LT_CONFIG 未正确配置，请编辑 config.js');
  }
  const client = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  async function deriveKey(password, salt) {
    const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 150000, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    );
  }

  async function encryptText(plain, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveKey(password, salt);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plain));
    const out = new Uint8Array(16 + 12 + ct.byteLength);
    out.set(salt, 0);
    out.set(iv, 16);
    out.set(new Uint8Array(ct), 28);
    let bin = '';
    for (let i = 0; i < out.length; i += 8192) bin += String.fromCharCode.apply(null, out.subarray(i, i + 8192));
    return btoa(bin);
  }

  async function decryptText(b64, password) {
    const bin = atob(b64);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    const salt = buf.slice(0, 16), iv = buf.slice(16, 28), ct = buf.slice(28);
    const key = await deriveKey(password, salt);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    return dec.decode(pt);
  }

  // 首次使用时写入的示例数据，与原项目一致
  function seedDoc() {
    const step = (id, title) => ({ id, title, description: '', note: '', position: id, done: false, done_at: null });
    const boards = [
      { id: 1, name: '音乐夹', position: 1, tasks: [] },
      { id: 2, name: '会计非常规事件', position: 2, tasks: [] },
      { id: 3, name: '内衣', position: 3, tasks: [{ id: 1, board_id: 3, title: '做质检单', description: '内衣出口质检全流程', due_date: null, position: 1, steps: [step(1, '联系质检单代办'), step(2, '联系运输公司'), step(3, '付款'), step(4, '运样品过来'), step(5, '送检'), step(6, '拿到结果')] }] },
      { id: 4, name: '服务', position: 4, tasks: [] },
      { id: 5, name: '挖掘机', position: 5, tasks: [] },
      { id: 6, name: '个人发展', position: 6, tasks: [] },
      { id: 7, name: '文化交流', position: 7, tasks: [] }
    ];
    return { __lt: 'v1', boards, operations: [], seq: { board: 7, task: 1, step: 6 } };
  }

  let doc = null, password = null, timer = null;
  const DOC_ID = cfg.DOC_ID || 'default';

  const store = {
    async unlock(pwd) {
      password = pwd;
      const { data, error } = await client
        .from('linetodo_doc').select('data').eq('id', DOC_ID).maybeSingle();
      if (error && error.code !== 'PGRST116') {
        console.error(error); throw new Error('数据库读取失败，请检查网络或配置');
      }
      if (!data) { doc = seedDoc(); await this.persistNow(); return; }
      try {
        const plain = await decryptText(data.data, pwd);
        const obj = JSON.parse(plain);
        if (obj.__lt !== 'v1') throw new Error('bad magic');
        doc = obj;
      } catch (e) {
        throw new Error('密码错误');
      }
    },
    getDoc() { if (!doc) throw new Error('尚未解锁'); return doc; },
    schedulePersist() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => this.persistNow().catch(e => console.error('[LT] 保存失败', e)), 250);
    },
    async persistNow() {
      if (!doc) return;
      const cipher = await encryptText(JSON.stringify(doc), password);
      const { error } = await client
        .from('linetodo_doc').upsert({ id: DOC_ID, data: cipher, updated_at: new Date().toISOString() });
      if (error) throw new Error('保存失败: ' + error.message);
    }
  };

  window.LTStore = store;
})();
