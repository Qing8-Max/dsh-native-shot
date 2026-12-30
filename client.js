window.__ModuleLoader__.load({
  id: 'dsh-native-shot',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    // ---------- model capability badges (from @local/model-capability-badges) ----------

    // Capability map keyed by provider/model. Each entry lists the supported modalities
    // (text / reasoning / vision) and is rendered as small text labels next to the model name.
    const CAPABILITIES = {
      'qwen-token-plan-cn/qwen3.8-max':        { text: true, reasoning: true, vision: true },
      'qwen-token-plan-cn/qwen3.8-flash':      { text: true, reasoning: true, vision: true },
      'qwen-token-plan-cn/qwen4-max':          { text: true, reasoning: true, vision: true },
      'qwen-token-plan-cn/deepseek-v4-pro':    { text: true, reasoning: true, vision: false },
      'qwen-token-plan-cn/deepseek-v4.1-flash':{ text: true, reasoning: true, vision: true },
      'qwen-token-plan-cn/deepseek-v4.1-flash-1017':{ text: true, reasoning: true, vision: true },
      'qwen-token-plan-cn/deepseek-v4.1-flash-1214':{ text: true, reasoning: true, vision: true },
      'qwen-token-plan-cn/glm-5.2':            { text: true, reasoning: true, vision: false },
      'qwen-token-plan-cn/glm-5.3':            { text: true, reasoning: true, vision: false },
      'qwen-token-plan-cn/glm-5.4':            { text: true, reasoning: true, vision: true },
    };

    const CAPABILITY_STYLES = `
      .mcb-tags { display: inline-flex; gap: 4px; margin-left: 6px; vertical-align: middle; }
      .mcb-tag {
        display: inline-flex; align-items: center; justify-content: center;
        height: 16px; padding: 0 4px;
        border-radius: 3px; font-size: 10px; font-weight: 600; line-height: 1;
        user-select: none; pointer-events: none; white-space: nowrap;
      }
      .mcb-tag--text   { background: rgba(88,166,255,0.15); color: #58a6ff; }
      .mcb-tag--reason { background: rgba(188,140,255,0.15); color: #bc8cff; }
      .mcb-tag--vision { background: rgba(63,185,80,0.15);  color: #3fb950; }
    `;

    function CapabilityTag({ kind, label }) {
      return h('span', { className: 'mcb-tag mcb-tag--' + kind, title: label }, label);
    }

    function CapabilityTags({ cap }) {
      if (!cap) return null;
      const items = [];
      if (cap.text) items.push(h(CapabilityTag, { key: 't', kind: 'text', label: '文本' }));
      if (cap.reasoning) items.push(h(CapabilityTag, { key: 'r', kind: 'reason', label: '推理' }));
      if (cap.vision) items.push(h(CapabilityTag, { key: 'v', kind: 'vision', label: '视觉' }));
      if (items.length === 0) return null;
      return h('span', { className: 'mcb-tags', 'aria-hidden': 'true' }, items);
    }

    function ModelCapabilityLabel(props) {
      const providerId = props.provider && props.provider.id;
      const modelId = props.model && props.model.id;
      const key = providerId && modelId ? providerId + '/' + modelId : '';
      const cap = CAPABILITIES[key];
      const name = (props.model && props.model.name) || modelId || '';
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 0 } },
        h('span', null, name),
        h(CapabilityTags, { cap }),
      );
    }

    const API = '/dsh-native-shot';
    const SNAP_PX = 12;

    const btnStyle = {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      minWidth: 28,
      height: 28,
      padding: '0 6px',
      border: '1px solid rgba(128,128,128,0.35)',
      borderRadius: 8,
      background: 'transparent',
      color: 'inherit',
      font: 'inherit',
      fontSize: 14,
      lineHeight: 1,
      cursor: 'pointer',
    };

    // ---------- helpers ----------

    function toBlob(canvas) {
      return new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/png'));
    }

    function loadImage(blob) {
      return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
          URL.revokeObjectURL(url);
          resolve(img);
        };
        img.onerror = () => {
          URL.revokeObjectURL(url);
          reject(new Error('图片解码失败'));
        };
        img.src = url;
      });
    }

    function snapTo(value, candidates) {
      let best = value;
      let bestDist = SNAP_PX + 1;
      for (const candidate of candidates) {
        const dist = Math.abs(candidate - value);
        if (dist < bestDist) {
          bestDist = dist;
          best = candidate;
        }
      }
      return best;
    }

    async function grabScreen() {
      const res = await fetch(API + '/capture', { cache: 'no-store' });
      if (!res.ok) {
        let detail = '';
        try {
          const j = await res.json();
          detail = (j && j.error) || '';
        } catch (e) {}
        throw new Error('抓屏失败 HTTP ' + res.status + ' ' + detail);
      }
      const blob = await res.blob();
      if (!blob || blob.size < 500) throw new Error('截图内容异常');
      return blob;
    }

    async function grabWindows() {
      try {
        const res = await fetch(API + '/windows', { cache: 'no-store' });
        return await res.json();
      } catch (e) {
        return [];
      }
    }

    // ---------- region picker ----------

    function pickRegion(blob, windows) {
      return new Promise((resolve) => {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        const root = document.createElement('div');
        let disposed = false;

        const cleanup = () => {
          if (disposed) return;
          disposed = true;
          window.removeEventListener('keydown', onKey, true);
          URL.revokeObjectURL(url);
          if (root.parentNode) root.parentNode.removeChild(root);
        };

        const onKey = (e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            cleanup();
            resolve(null);
          }
        };

        root.style.cssText = [
          'position:fixed', 'inset:0', 'z-index:2147483000',
          'background:rgba(0,0,0,0.45)', 'cursor:crosshair',
          'display:flex', 'align-items:center', 'justify-content:center',
          'user-select:none',
        ].join(';');

        const sel = document.createElement('div');
        sel.style.cssText = [
          'position:fixed', 'border:1px solid #4c9aff',
          'background:rgba(76,154,255,0.15)', 'display:none',
          'pointer-events:none', 'box-shadow:0 0 0 9999px rgba(0,0,0,0.45)',
        ].join(';');

        const hint = document.createElement('div');
        hint.textContent = '拖动框选（自动吸附窗口边缘）· 双击截全屏 · Esc 取消';
        hint.style.cssText = [
          'position:fixed', 'top:16px', 'left:50%', 'transform:translateX(-50%)',
          'padding:6px 12px', 'border-radius:8px', 'font:13px/1.4 system-ui,sans-serif',
          'color:#fff', 'background:rgba(0,0,0,0.7)', 'pointer-events:none',
        ].join(';');

        let startX = 0;
        let startY = 0;
        let dragging = false;
        let xs = [];
        let ys = [];

        const onDown = (e) => {
          if (e.button !== 0) return;
          dragging = true;
          startX = e.clientX;
          startY = e.clientY;
          sel.style.display = 'block';
          sel.style.left = startX + 'px';
          sel.style.top = startY + 'px';
          sel.style.width = '0px';
          sel.style.height = '0px';
        };

        const onMove = (e) => {
          if (!dragging) return;
          const box = img.getBoundingClientRect();
          let left = Math.min(startX, e.clientX);
          let top = Math.min(startY, e.clientY);
          let right = Math.max(startX, e.clientX);
          let bottom = Math.max(startY, e.clientY);

          left = snapTo(left, xs);
          right = snapTo(right, xs);
          top = snapTo(top, ys);
          bottom = snapTo(bottom, ys);

          left = Math.max(box.left, Math.min(left, box.right));
          right = Math.max(box.left, Math.min(right, box.right));
          top = Math.max(box.top, Math.min(top, box.bottom));
          bottom = Math.max(box.top, Math.min(bottom, box.bottom));

          sel.style.left = left + 'px';
          sel.style.top = top + 'px';
          sel.style.width = Math.max(0, right - left) + 'px';
          sel.style.height = Math.max(0, bottom - top) + 'px';
        };

        const onUp = () => {
          if (!dragging) return;
          dragging = false;
          const rect = sel.getBoundingClientRect();
          if (rect.width < 8 || rect.height < 8) {
            sel.style.display = 'none';
            return;
          }
          const box = img.getBoundingClientRect();
          const scaleX = img.naturalWidth / box.width;
          const scaleY = img.naturalHeight / box.height;
          const sx = Math.max(0, (rect.left - box.left) * scaleX);
          const sy = Math.max(0, (rect.top - box.top) * scaleY);
          const sw = Math.min(img.naturalWidth - sx, rect.width * scaleX);
          const sh = Math.min(img.naturalHeight - sy, rect.height * scaleY);
          if (sw < 2 || sh < 2) {
            sel.style.display = 'none';
            return;
          }
          const canvas = document.createElement('canvas');
          canvas.width = Math.round(sw);
          canvas.height = Math.round(sh);
          canvas.getContext('2d').drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
          cleanup();
          canvas.toBlob((out) => resolve(out), 'image/png');
        };

        const onDouble = (e) => {
          e.preventDefault();
          cleanup();
          resolve(blob);
        };

        img.onload = () => {
          img.style.cssText = 'max-width:100vw;max-height:100vh;display:block;pointer-events:none';
          const box = img.getBoundingClientRect();
          const scaleX = box.width / img.naturalWidth;
          const scaleY = box.height / img.naturalHeight;

          xs = [box.left, box.right];
          ys = [box.top, box.bottom];

          const outlines = document.createElement('div');
          if (Array.isArray(windows)) {
            for (const win of windows.slice(0, 40)) {
              if (!win || !win.w || !win.h) continue;
              const left = box.left + win.x * scaleX;
              const top = box.top + win.y * scaleY;
              const width = win.w * scaleX;
              const height = win.h * scaleY;
              if (left < box.left - 1 || top < box.top - 1) continue;
              if (left + width > box.right + 1 || top + height > box.bottom + 1) continue;
              xs.push(left, left + width);
              ys.push(top, top + height);
              const line = document.createElement('div');
              line.style.cssText = [
                'position:fixed', 'pointer-events:none',
                `left:${left}px`, `top:${top}px`, `width:${width}px`, `height:${height}px`,
                'border:1px dashed rgba(76,154,255,0.45)', 'border-radius:2px',
              ].join(';');
              outlines.appendChild(line);
            }
          }

          root.appendChild(img);
          root.appendChild(outlines);
          root.appendChild(sel);
          root.appendChild(hint);
          document.body.appendChild(root);
          root.addEventListener('mousedown', onDown);
          root.addEventListener('mousemove', onMove);
          root.addEventListener('mouseup', onUp);
          root.addEventListener('dblclick', onDouble);
          window.addEventListener('keydown', onKey, true);
        };
        img.onerror = () => {
          cleanup();
          resolve(null);
        };
        img.src = url;
      });
    }

    // ---------- editor (brush + recrop) ----------

    /**
     * Draw over the capture with a brush, or pick a new crop region.
     * Resolves with the edited PNG blob, or null when cancelled.
     */
    function editImage(blob) {
      return new Promise(async (resolve) => {
        let img;
        try {
          img = await loadImage(blob);
        } catch (e) {
          resolve(blob);
          return;
        }

        const root = document.createElement('div');
        root.style.cssText = [
          'position:fixed', 'inset:0', 'z-index:2147483001',
          'background:rgba(15,17,21,0.92)',
          'display:flex', 'flex-direction:column',
          'align-items:center', 'justify-content:center',
          'gap:12px', 'user-select:none',
        ].join(';');

        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx2d = canvas.getContext('2d');
        ctx2d.drawImage(img, 0, 0);

        const scale = Math.min(
          (window.innerWidth - 80) / img.naturalWidth,
          (window.innerHeight - 160) / img.naturalHeight,
          1,
        );
        canvas.style.cssText = [
          `width:${Math.round(img.naturalWidth * scale)}px`,
          `height:${Math.round(img.naturalHeight * scale)}px`,
          'box-shadow:0 8px 32px rgba(0,0,0,0.6)',
          'cursor:crosshair',
          'border-radius:4px',
        ].join(';');

        const bar = document.createElement('div');
        bar.style.cssText = [
          'display:flex', 'align-items:center', 'gap:10px',
          'padding:8px 14px', 'border-radius:10px',
          'background:rgba(255,255,255,0.08)',
          'font:13px/1.4 system-ui,sans-serif', 'color:#e8eaed',
        ].join(';');

        const mkBtn = (text, onClick, active) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = text;
          b.style.cssText = [
            'padding:5px 10px', 'border-radius:7px', 'cursor:pointer',
            'border:1px solid rgba(255,255,255,0.25)',
            'background:' + (active ? '#4c9aff' : 'transparent'),
            'color:#fff', 'font:13px/1 system-ui,sans-serif',
          ].join(';');
          b.addEventListener('click', onClick);
          return b;
        };

        const COLORS = ['#ff4d4f', '#ffb020', '#4c9aff', '#22c55e', '#ffffff', '#111111'];
        let color = COLORS[0];
        let width = 4;
        let tool = 'brush';
        let drawing = false;
        let lastX = 0;
        let lastY = 0;
        let cropStart = null;
        let cropRect = null;
        const undoStack = [];
        const MAX_UNDO = 20;

        const pushUndo = () => {
          undoStack.push(ctx2d.getImageData(0, 0, canvas.width, canvas.height));
          if (undoStack.length > MAX_UNDO) undoStack.shift();
        };

        const toCanvas = (e) => {
          const rect = canvas.getBoundingClientRect();
          return {
            x: ((e.clientX - rect.left) / rect.width) * canvas.width,
            y: ((e.clientY - rect.top) / rect.height) * canvas.height,
          };
        };

        const onDown = (e) => {
          if (e.button !== 0) return;
          const p = toCanvas(e);
          if (tool === 'crop') {
            cropStart = p;
            cropRect = null;
            return;
          }
          pushUndo();
          drawing = true;
          lastX = p.x;
          lastY = p.y;
          ctx2d.strokeStyle = color;
          ctx2d.lineWidth = width;
          ctx2d.lineCap = 'round';
          ctx2d.lineJoin = 'round';
          ctx2d.beginPath();
          ctx2d.moveTo(p.x, p.y);
          ctx2d.lineTo(p.x + 0.01, p.y);
          ctx2d.stroke();
        };

        let cropOverlay = null;

        const redrawCrop = () => {
          if (cropOverlay && cropOverlay.parentNode) cropOverlay.parentNode.removeChild(cropOverlay);
          cropOverlay = null;
          if (!cropRect) return;
          const rect = cropRect;
          const canvasBox = canvas.getBoundingClientRect();
          const rootBox = root.getBoundingClientRect();
          const px = (rect.x / canvas.width) * canvasBox.width;
          const py = (rect.y / canvas.height) * canvasBox.height;
          const pw = (rect.w / canvas.width) * canvasBox.width;
          const ph = (rect.ht / canvas.height) * canvasBox.height;
          const div = document.createElement('div');
          div.style.cssText = [
            'position:fixed', 'pointer-events:none', 'z-index:2147483002',
            `left:${canvasBox.left - rootBox.left + px}px`,
            `top:${canvasBox.top - rootBox.top + py}px`,
            `width:${pw}px`, `height:${ph}px`,
            'border:2px solid #4c9aff', 'background:rgba(76,154,255,0.12)',
          ].join(';');
          root.appendChild(div);
          cropOverlay = div;
        };

        const onMove = (e) => {
          const p = toCanvas(e);
          if (tool === 'crop' && cropStart) {
            cropRect = {
              x: Math.max(0, Math.min(cropStart.x, p.x)),
              y: Math.max(0, Math.min(cropStart.y, p.y)),
              w: Math.min(canvas.width, Math.abs(p.x - cropStart.x)),
              ht: Math.min(canvas.height, Math.abs(p.y - cropStart.y)),
            };
            redrawCrop();
            return;
          }
          if (!drawing) return;
          ctx2d.strokeStyle = color;
          ctx2d.lineWidth = width;
          ctx2d.lineCap = 'round';
          ctx2d.lineJoin = 'round';
          ctx2d.beginPath();
          ctx2d.moveTo(lastX, lastY);
          ctx2d.lineTo(p.x, p.y);
          ctx2d.stroke();
          lastX = p.x;
          lastY = p.y;
        };

        const onUp = () => {
          if (tool === 'crop') {
            cropStart = null;
            return;
          }
          drawing = false;
        };

        const finish = (result) => {
          window.removeEventListener('keydown', onKey, true);
          window.removeEventListener('mouseup', onUp);
          if (root.parentNode) root.parentNode.removeChild(root);
          resolve(result);
        };

        const onKey = (e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            finish(null);
          }
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
            e.preventDefault();
            const prev = undoStack.pop();
            if (prev) ctx2d.putImageData(prev, 0, 0);
          }
        };

        const brushBtn = mkBtn('画笔', () => {
          tool = 'brush';
          syncTools();
        }, true);
        const cropBtn = mkBtn('裁剪', () => {
          tool = 'crop';
          cropRect = null;
          redrawCrop();
          syncTools();
        }, false);

        function syncTools() {
          brushBtn.style.background = tool === 'brush' ? '#4c9aff' : 'transparent';
          cropBtn.style.background = tool === 'crop' ? '#4c9aff' : 'transparent';
        }

        bar.appendChild(brushBtn);
        bar.appendChild(cropBtn);

        for (const c of COLORS) {
          const dot = document.createElement('button');
          dot.type = 'button';
          dot.title = c;
          dot.style.cssText = [
            'width:20px', 'height:20px', 'border-radius:50%', 'cursor:pointer',
            'border:2px solid ' + (c === color ? '#fff' : 'rgba(255,255,255,0.3)'),
            'background:' + c, 'padding:0',
          ].join(';');
          dot.addEventListener('click', () => {
            color = c;
            tool = 'brush';
            syncTools();
            for (const child of bar.querySelectorAll('[data-color]')) {
              child.style.borderColor = child.dataset.color === color ? '#fff' : 'rgba(255,255,255,0.3)';
            }
          });
          dot.dataset.color = c;
          bar.appendChild(dot);
        }

        for (const w of [2, 4, 8]) {
          const b = mkBtn(String(w), () => {
            width = w;
            tool = 'brush';
            syncTools();
            for (const child of bar.querySelectorAll('[data-width]')) {
              child.style.borderColor = child.dataset.width === String(width) ? '#fff' : 'rgba(255,255,255,0.25)';
            }
          }, false);
          b.dataset.width = String(w);
          bar.appendChild(b);
        }

        bar.appendChild(
          mkBtn('撤销', () => {
            const prev = undoStack.pop();
            if (prev) ctx2d.putImageData(prev, 0, 0);
          }),
        );

        bar.appendChild(
          mkBtn('✓ 插入', async () => {
            if (tool === 'crop' && cropRect && cropRect.w > 4 && cropRect.ht > 4) {
              const out = document.createElement('canvas');
              out.width = Math.round(cropRect.w);
              out.height = Math.round(cropRect.ht);
              out.getContext('2d').drawImage(
                canvas,
                Math.round(cropRect.x), Math.round(cropRect.y),
                out.width, out.height,
                0, 0, out.width, out.height,
              );
              finish(await toBlob(out));
              return;
            }
            finish(await toBlob(canvas));
          }),
        );

        bar.appendChild(mkBtn('取消', () => finish(null)));

        canvas.addEventListener('mousedown', onDown);
        canvas.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
        window.addEventListener('keydown', onKey, true);

        root.appendChild(canvas);
        root.appendChild(bar);
        document.body.appendChild(root);
      });
    }

    // ---------- insert ----------

    function insertAsPaste(blob) {
      const file = new File([blob], 'screenshot.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const ev = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      const active = document.activeElement;
      if (active && typeof active.blur === 'function') active.blur();
      document.dispatchEvent(ev);
    }

    // ---------- desktop notification control ----------

    const switchBtnStyle = {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 4,
      height: 28,
      padding: '0 8px',
      border: '1px solid rgba(128,128,128,0.35)',
      borderRadius: 8,
      background: 'transparent',
      color: 'inherit',
      font: 'inherit',
      fontSize: 13,
      lineHeight: 1,
      cursor: 'pointer',
    };

    async function getJson(url) {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    }

    async function postJson(url, body) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        let detail = '';
        try {
          const j = await res.json();
          detail = (j && j.error) || '';
        } catch (e) {}
        throw new Error('HTTP ' + res.status + ' ' + detail);
      }
      return await res.json();
    }

    /**
     * 桌面通知开关。
     *
     * 图标 + 开/关：左键开关，右键发一条测试通知（三档声音轮着来，方便对比）。
     * DSH 窗口在前台时不会打扰（由 helpers/notify-toast.ps1 判定）。
     */
    function NotifySwitch() {
      const [state, setState] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [note, setNote] = React.useState('');

      const refresh = React.useCallback(async () => {
        try {
          setState(await getJson('/dsh-notify/state'));
        } catch (e) {
          setState(null);
        }
      }, []);

      React.useEffect(() => {
        refresh();
        const id = setInterval(refresh, 10000);
        return () => clearInterval(id);
      }, [refresh]);

      const ready = Boolean(state && state.ready);
      const enabled = Boolean(state && state.enabled);

      const toggle = async () => {
        if (busy || !ready) return;
        setBusy(true);
        setNote('');
        try {
          const r = await postJson('/dsh-notify/set', { enabled: !enabled });
          setState(r);
          setNote(!r.enabled ? '通知已关' : '通知已开');
          setTimeout(() => setNote(''), 3000);
        } catch (e) {
          setNote('切换失败：' + ((e && e.message) || String(e)));
          setTimeout(() => setNote(''), 6000);
        } finally {
          setBusy(false);
        }
      };

      const test = async () => {
        if (busy || !ready) return;
        setBusy(true);
        try {
          const r = await postJson('/dsh-notify/test', {});
          setNote(r && r.suppressed ? 'DSH 在前台，已跳过' : '已依次播放三档：回复 → 待办 → 出错');
          setTimeout(() => setNote(''), 4000);
        } catch (e) {
          setNote('测试失败：' + ((e && e.message) || String(e)));
          setTimeout(() => setNote(''), 6000);
        } finally {
          setBusy(false);
        }
      };

      return h(
        'div',
        { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
        h(
          'button',
          {
            type: 'button',
            onClick: toggle,
            onContextMenu: (event) => {
              if (event && typeof event.preventDefault === 'function') event.preventDefault();
              test();
            },
            disabled: busy || !ready,
            title:
              '桌面通知：仅主会话的回复完成、需要你选择/审批、出错时提醒（三档声音不同）。' +
              '\n子代理/侧会话不提醒；主代理等待子代理的中间回合也不提醒。' +
              '\nDSH 窗口在前台时不打扰。' +
              '\n左键：' +
              (enabled ? '关掉通知' : '打开通知') +
              '\n右键：发一条测试通知（三档声音轮换）',
            style: Object.assign({}, switchBtnStyle, {
              opacity: busy || !ready ? 0.55 : 1,
              borderColor: enabled ? 'rgba(240,170,60,0.55)' : 'rgba(128,128,128,0.35)',
              color: enabled ? 'inherit' : 'rgba(160,160,160,0.9)',
              padding: '0 7px',
              gap: 5,
            }),
          },
          h(
            'svg',
            {
              width: 15,
              height: 15,
              viewBox: '0 0 24 24',
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: 1.9,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
              style: { opacity: enabled ? 1 : 0.4 },
            },
            React.createElement('path', { d: 'M18 9a6 6 0 1 0-12 0c0 5-2 6-2 6h16s-2-1-2-6' }),
            React.createElement('path', { d: 'M10.5 19a2 2 0 0 0 3 0' }),
            enabled ? null : React.createElement('line', { x1: 4, y1: 20, x2: 20, y2: 4 }),
          ),
          h('span', { style: { fontSize: 12, opacity: 0.9 } }, enabled ? '开' : '关'),
        ),
        note ? h('span', { style: { fontSize: 12, opacity: 0.75, whiteSpace: 'nowrap' } }, note) : null,
      );
    }

    // ---------- component ----------

    function ShotButton() {
      const [state, setState] = React.useState('idle');
      const [msg, setMsg] = React.useState('');
      const timer = React.useRef(null);

      const stopTimer = () => {
        if (timer.current) {
          clearTimeout(timer.current);
          timer.current = null;
        }
      };

      const flash = (text, kind) => {
        setMsg(text);
        setState(kind || 'idle');
        stopTimer();
        timer.current = setTimeout(() => {
          setMsg('');
          setState('idle');
        }, 6000);
      };

      React.useEffect(() => () => stopTimer(), []);

      const shoot = async () => {
        if (state === 'busy') return;
        setState('busy');
        stopTimer();
        try {
          setMsg('截屏中…');
          const [shot, windows] = await Promise.all([grabScreen(), grabWindows()]);

          setMsg('框选中…');
          const cropped = await pickRegion(shot, windows);
          if (!cropped) {
            flash('已取消', 'idle');
            return;
          }

          setMsg('编辑中…');
          const edited = await editImage(cropped);
          if (!edited) {
            flash('已取消', 'idle');
            return;
          }

          insertAsPaste(edited);
          flash('已插入 ' + Math.round(edited.size / 1024) + 'KB', 'ok');
        } catch (err) {
          flash('失败：' + ((err && err.message) || String(err)), 'err');
        }
      };

      const busy = state === 'busy';

      return h(
        'div',
        { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
        h(
          'button',
          {
            type: 'button',
            onClick: shoot,
            disabled: busy,
            title: '截图（拖框选择 / 双击全屏 / 标注后插入）',
            style: Object.assign({}, btnStyle, busy ? { opacity: 0.6 } : null),
          },
          busy ? '⏳' : '📷',
        ),
        msg
          ? h(
              'span',
              {
                style: {
                  fontSize: 12,
                  opacity: 0.8,
                  color: state === 'err' ? '#e5534b' : 'inherit',
                  whiteSpace: 'nowrap',
                },
              },
              msg,
            )
          : null,
      );
    }

    const REFRESH_RESTART_REASONS = {
      'host-module': '有改动属于 DSH 主程序，当前进程不能热替换',
      'unmanaged-plugin': '有插件不是由宿主 Loader 托管的，无法原地热替换',
      'module-comparison': '宿主无法比较已加载模块与磁盘文件',
      'package-moved': '插件包位置已经改变',
      'unknown': '存在必须重启才能加载的改动',
    };

    function hotRefreshStallMessage(result) {
      const code = result && result.reason;
      const explanation = REFRESH_RESTART_REASONS[code] || REFRESH_RESTART_REASONS.unknown;
      const count = Number(result && result.pendingCount);
      return '已执行热刷新，但部分改动仍需完整重启 DSH 才能生效：' + explanation
        + (Number.isInteger(count) && count > 0 ? '（' + count + ' 个模块）' : '')
        + '。当前页面不会自动刷新。';
    }

    /**
     * 输入框旁的常驻热刷新图标按钮（普通会话 composer.dock 与空白会话 HeroDockRow 共用）。
     * 只显示循环箭头图标，悬停提示与无障碍名称说明用途；状态文字只在旁边临时显示。
     *
     * 宿主用公开 HMR 接口重组合 profile，成功后刷新当前页面；失败或存在
     * 必须重启的改动时就地显示原因，不自动刷新。
     */
    function HotRefreshButton() {
      const [busy, setBusy] = React.useState(false);
      const [failed, setFailed] = React.useState(false);
      const [note, setNote] = React.useState('');
      const secondary = 'var(--dsw-alias-label-secondary, rgba(128,128,128,0.95))';
      const danger = 'var(--dsw-alias-state-danger-primary, #e06c75)';

      const refresh = async () => {
        if (busy) return;
        setBusy(true);
        setFailed(false);
        setNote('正在重载插件与配置，请稍候…');
        try {
          const result = await postJson('/dsh-native-shot/refresh', {});
          if (result && result.ok === true && result.restartRequired !== true) {
            setNote('热重载完成，正在刷新界面…');
            window.location.reload();
            return;
          }
          if (result && result.restartRequired === true) {
            setFailed(true);
            setNote(hotRefreshStallMessage(result));
            setBusy(false);
            return;
          }
          throw new Error((result && result.error) || '宿主未返回有效的热刷新结果');
        } catch (e) {
          setFailed(true);
          setNote('刷新失败：' + ((e && e.message) || String(e)) + '。请完整重启 DSH 后重试。');
          setBusy(false);
        }
      };

      return h(
        'div',
        {
          'aria-busy': busy,
          'data-dsh-native-shot-refresh': '',
          style: { display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 },
        },
        h(
          'button',
          {
            type: 'button',
            'aria-label': '热刷新软件',
            onClick: refresh,
            disabled: busy,
            title: busy
              ? '正在重载插件并刷新界面'
              : '热刷新软件：重新加载磁盘上已变更的插件代码与配置，然后刷新当前界面。无需重启 DSH 进程，也不会清除会话。仅当 DSH 启用 HMR 时可用；涉及 DSH 主程序、未托管插件或宿主无法比较模块的改动，仍需完整重启。',
            style: Object.assign({}, switchBtnStyle, {
              width: 28,
              padding: 0,
              flexShrink: 0,
              opacity: busy ? 0.55 : 1,
              cursor: busy ? 'not-allowed' : 'pointer',
            }),
          },
          h(
            'svg',
            {
              width: 15,
              height: 15,
              viewBox: '0 0 24 24',
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: 1.9,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
              style: { opacity: busy ? 0.55 : 1 },
              'aria-hidden': 'true',
            },
            React.createElement('path', { d: 'M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8' }),
            React.createElement('path', { d: 'M3 3v5h5' }),
            React.createElement('path', { d: 'M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16' }),
            React.createElement('path', { d: 'M16 16h5v5' }),
          ),
        ),
        note
          ? h(
              'span',
              {
                role: failed ? 'alert' : 'status',
                'aria-live': failed ? 'assertive' : 'polite',
                'data-dsh-native-shot-refresh-note': '',
                style: {
                  fontSize: 12,
                  lineHeight: '18px',
                  color: failed ? danger : secondary,
                  maxWidth: 420,
                  minWidth: 0,
                  overflowWrap: 'anywhere',
                },
              },
              note,
            )
          : null,
      );
    }

    /**
     * 「插件」→ 截图插件详情页里的「内置模式压缩」开关与强度。
     *
     * 五个 DSH 自带模式归截图插件管理：只调它们运行中的 compaction-basic
     * 配置，不修改安装目录、内置预设文件，也不碰十个自制模式。
     */
    function BuiltinCompactionSettings() {
      const [state, setState] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [note, setNote] = React.useState('');
      const [draft, setDraft] = React.useState(null);

      const load = React.useCallback(async () => {
        try {
          setState(await getJson('/dsh-native-shot/compaction/state'));
        } catch (e) {
          setState({ ready: false, error: (e && e.message) || String(e) });
        }
      }, []);

      React.useEffect(() => {
        load();
      }, [load]);

      const ready = Boolean(state && state.ready);
      const enabled = Boolean(state && state.enabled);
      const appliedStrength = state && Number.isInteger(state.strength) ? state.strength : 100;
      const range = (state && state.range) || { min: 1, max: 100, step: 1, headroomTokens: 8192 };
      const draftStrength = draft === null ? appliedStrength : draft;
      const dirty = ready && draft !== null && draft !== appliedStrength;
      const canToggle = ready && !busy;
      const canApply = ready && !busy && dirty;
      const policies = (state && state.policies) || {};
      const policyValues = Object.keys(policies).map((key) => policies[key]);
      const policy = policyValues[0] || null;
      const limits = Array.from(new Set(policyValues.map((item) => item.maxTokens))).sort((a, b) => a - b);

      const save = async (body, successText, clearDraft) => {
        if (busy) return;
        setBusy(true);
        setNote('');
        try {
          const r = await postJson('/dsh-native-shot/compaction/set', body);
          if (!r || r.ok !== true) throw new Error((r && r.error) || '宿主未返回保存结果');
          setState(r);
          if (clearDraft) setDraft(null);
          setNote(typeof successText === 'function' ? successText(r) : successText);
        } catch (e) {
          setNote('保存失败：' + ((e && e.message) || String(e)));
        } finally {
          setBusy(false);
        }
      };

      const toggle = async () => {
        if (!canToggle) return;
        const next = !enabled;
        await save(
          { enabled: next },
          next ? '内置模式深度压缩已启用，五个自带模式使用深度策略，新会话生效' : '内置模式深度压缩已关闭，五个自带模式恢复原生压缩',
          false,
        );
      };

      const applyStrength = async () => {
        if (!canApply) return;
        const value = draftStrength;
        await save({ strength: value }, '内置模式压缩强度已设为 ' + value + '，新会话生效', true);
      };

      const muted = 'var(--dsw-alias-label-tertiary, rgba(128,128,128,0.85))';
      const secondary = 'var(--dsw-alias-label-secondary, rgba(128,128,128,0.95))';
      const formatTokens = (value) => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
      const formatRatio = (value) => {
        const percent = (value * 100).toFixed(1);
        return percent.replace(/\.0$/, '') + '%';
      };
      const stateText = busy
        ? '处理中…'
        : !ready
          ? '读取中…'
          : enabled
            ? '已启用'
            : '已关闭';
      const policySummary = policy
        ? '当前参数：触发阈值 ' + formatRatio(policy.thresholdRatio)
          + '，保留 ' + formatTokens(policy.retainTokens) + ' Token，预留余量 ' + formatTokens(policy.headroomTokens)
          + ' Token；摘要上限 ' + limits.map(formatTokens).join(' / ') + ' Token。'
        : '';

      return h(
        'section',
        {
          'aria-label': '内置模式压缩设置',
          'data-dsh-native-shot-compaction-settings': '',
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
            padding: '16px 18px',
            border: '1px solid var(--dsw-alias-border-l3, rgba(128,128,128,0.28))',
            borderRadius: 12,
            background: 'var(--dsw-alias-bg-l2, transparent)',
            color: 'var(--dsw-alias-label-primary, inherit)',
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16 } },
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } },
            h(
              'div',
              { style: { fontSize: 14, lineHeight: '20px', fontWeight: 500 } },
              '内置模式压缩',
            ),
            h(
              'div',
              { style: { fontSize: 13, lineHeight: '20px', color: secondary } },
              '为 DSH 自带的 Standard、Chat、PTC、Minimal、Cordis 五个模式启用深度上下文压缩。关闭后这五个模式恢复原生压缩；不影响 dsh-dev-modes 的十个自制模式，也不改变工具结果裁剪。新会话生效。',
            ),
            h(
              'div',
              { style: { fontSize: 12, lineHeight: '18px', color: muted } },
              '内置模式压缩现已由截图插件 dsh-native-shot 提供；自制模式压缩在 dsh-dev-modes 的插件设置页单独控制。',
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6, flexShrink: 0 } },
            h(
              'button',
              {
                type: 'button',
                role: 'switch',
                'aria-checked': enabled,
                'aria-label': '启用内置模式深度压缩',
                title: '启用或禁用内置模式深度压缩',
                disabled: !canToggle,
                onClick: toggle,
                style: {
                  boxSizing: 'border-box',
                  position: 'relative',
                  display: 'inline-flex',
                  alignItems: 'center',
                  width: 40,
                  height: 24,
                  padding: 3,
                  border: '1px solid ' + (enabled
                    ? 'var(--dsw-alias-state-business-primary, #4c8dff)'
                    : 'var(--dsw-alias-border-l2, rgba(128,128,128,0.45))'),
                  borderRadius: 12,
                  background: enabled
                    ? 'var(--dsw-alias-state-business-primary, #4c8dff)'
                    : 'var(--dsw-alias-border-l2, rgba(128,128,128,0.35))',
                  cursor: canToggle ? 'pointer' : 'not-allowed',
                  opacity: ready ? (busy ? 0.65 : 1) : 0.5,
                  transition: 'background 120ms ease',
                },
              },
              h('span', {
                style: {
                  display: 'block',
                  width: 16,
                  height: 16,
                  borderRadius: '50%',
                  background: '#fff',
                  boxShadow: '0 1px 2px rgba(0,0,0,0.28)',
                  transform: enabled ? 'translateX(16px)' : 'translateX(0)',
                  transition: 'transform 120ms ease',
                },
              }),
            ),
            h(
              'span',
              {
                'aria-live': 'polite',
                style: { fontSize: 12, lineHeight: '16px', color: enabled ? secondary : muted, whiteSpace: 'nowrap' },
              },
              stateText,
            ),
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10 } },
          h(
            'label',
            { htmlFor: 'dsh-native-shot-compaction-strength', style: { fontSize: 13, color: secondary } },
            '压缩强度',
          ),
          h('input', {
            id: 'dsh-native-shot-compaction-strength',
            type: 'range',
            min: range.min,
            max: range.max,
            step: range.step,
            value: draftStrength,
            disabled: !ready || busy,
            'aria-label': '内置模式压缩强度',
            title: '1 最温和，100 最深；松开滑块后点「应用强度」保存',
            onChange: (event) => {
              const value = Number(event && event.target && event.target.value);
              if (Number.isInteger(value) && value >= range.min && value <= range.max) setDraft(value);
            },
            style: { flex: '1 1 180px', minWidth: 120, accentColor: 'var(--dsw-alias-state-business-primary, #4c8dff)' },
          }),
          h(
            'span',
            {
              'data-dsh-native-shot-compaction-strength-value': '',
              style: { fontSize: 12, minWidth: 82, textAlign: 'right', color: secondary, fontVariantNumeric: 'tabular-nums' },
            },
            '强度 ' + draftStrength + ' / ' + range.max,
          ),
          h(
            'button',
            {
              type: 'button',
              disabled: !canApply,
              onClick: applyStrength,
              title: dirty ? '把当前滑块强度应用到五个自带模式并保存' : '滑块强度已应用',
              style: {
                boxSizing: 'border-box',
                height: 28,
                padding: '0 12px',
                border: '1px solid ' + (dirty
                  ? 'var(--dsw-alias-state-business-primary, #4c8dff)'
                  : 'var(--dsw-alias-border-l2, rgba(128,128,128,0.35))'),
                borderRadius: 8,
                background: 'transparent',
                color: 'inherit',
                font: 'inherit',
                fontSize: 12,
                cursor: canApply ? 'pointer' : 'not-allowed',
                opacity: canApply ? 1 : 0.5,
              },
            },
            busy ? '处理中…' : dirty ? '应用强度' : '已应用',
          ),
        ),
        h(
          'div',
          { style: { fontSize: 12, lineHeight: '18px', color: muted } },
          '强度 100 最深：触发阈值 12%，保留 24,000 Token。降低强度会提高触发阈值并保留更多上下文，1 最温和：阈值 40%，保留 48,000 Token。关闭时使用 DSH 原生压缩默认值（阈值 80%，保留比例 16%）。',
        ),
        policySummary
          ? h('div', { style: { fontSize: 12, lineHeight: '18px', color: secondary } }, policySummary)
          : null,
        state && state.error
          ? h(
              'div',
              { role: 'alert', style: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-state-danger-primary, #e06c75)' } },
              (ready ? '应用异常：' : '读取失败：') + state.error,
            )
          : null,
        !ready && !(state && state.error)
          ? h(
              'div',
              { role: 'status', style: { fontSize: 12, lineHeight: '18px', color: muted } },
              '正在读取内置模式压缩状态…',
            )
          : null,
        note
          ? h(
              'div',
              { role: 'status', 'aria-live': 'polite', style: { fontSize: 12, lineHeight: '18px', color: secondary } },
              note,
            )
          : null,
        h(
          'div',
          { style: { fontSize: 12, lineHeight: '18px', color: muted } },
          '设置保存在截图插件自己的数据目录，不写入 DSH 安装目录、内置预设或其他插件的设置；已经运行的会话可能继续使用旧参数，新会话或重新进入后生效。',
        ),
      );
    }

    /**
     * 新会话（hero）状态下，消息还没发出时没有 Agent，`conversation.composer.dock`
     * 也不会渲染。这里在输入框上方的 `conversation.input.dock` 里补一份同一组控件；
     * 一旦会话不再是空白状态、进入正常 composer，就把这行隐藏，避免和下方重复。
     */
    function HeroDockRow(props) {
      const session = props.useSession((s) => s);
      const summaryBlank = props.useSessions((s) => (props.sessionId ? s.byId[props.sessionId]?.blank : undefined));
      const blank = session
        ? session.blank === true && !session.promptAttempted && !session.running
        : summaryBlank === true;
      if (!props.sessionId || !blank) return null;
      return h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 6,
            flexWrap: 'wrap',
            padding: '2px 8px',
          },
        },
        h(ShotButton, props),
        h(NotifySwitch, props),
        h(HotRefreshButton, props),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'dsh-native-shot', order: 5 },
            ShotButton,
          ),
        );
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'dsh-native-shot-notify', order: 7 },
            NotifySwitch,
          ),
        );
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'dsh-native-shot-refresh', order: 8 },
            HotRefreshButton,
          ),
        );
        ctx.slots.inject('conversation.input.dock', () =>
          ctx.slots.register(
            { name: 'conversation.input.dock', id: 'dsh-native-shot-hero', order: 30 },
            HeroDockRow,
          ),
        );
        ctx.effect(() => {
          const style = document.createElement('style');
          style.setAttribute('data-dsh-native-shot-model-badges', '');
          style.textContent = CAPABILITY_STYLES;
          document.head.appendChild(style);
          return () => style.remove();
        }, 'dsh-native-shot: model capability badge styles');
        ctx.slots.inject('conversation.input.model.label', () =>
          ctx.slots.register(
            { name: 'conversation.input.model.label', id: 'dsh-native-shot-model-badges' },
            ModelCapabilityLabel,
          ),
        );
        ctx.effect(
          () => ctx.slots.inject('plugins.bundle.config', () =>
            ctx.slots.register(
              { name: 'plugins.bundle.config', key: 'dsh-native-shot' },
              BuiltinCompactionSettings,
            ),
          ),
          'dsh-native-shot: built-in compaction settings',
        );
      },
      __internals: {
        BuiltinCompactionSettings,
        HotRefreshButton,
        HeroDockRow,
        ShotButton,
        NotifySwitch,
        CAPABILITIES,
        ModelCapabilityLabel,
      },
    };
  },
});
