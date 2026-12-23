window.__ModuleLoader__.load({
  id: 'dsh-native-shot',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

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

    // ---------- quiet-run / desktop-notify controls ----------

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

    function stateUrl(apiPath, sessionId) {
      return apiPath + '/state' + (sessionId ? '?sessionId=' + encodeURIComponent(sessionId) : '');
    }

    /**
     * 一个开关按钮。
     * sessionId 来自插槽标准 props —— 必须带上，否则宿主只能猜"当前会话"，
     * 多开窗口时会写到别的会话去（表现就是"点了没反应 / 关不掉"）。
     */
    function SwitchButton({ apiPath, sessionId, swKey, iconOn, iconOff, labelOn, labelOff, titleOn, titleOff }) {
      const [value, setValue] = React.useState(true);
      const [ready, setReady] = React.useState(false);
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');

      const refresh = React.useCallback(async () => {
        try {
          const s = await getJson(stateUrl(apiPath, sessionId));
          setReady(Boolean(s.ready));
          setValue(s[swKey] !== false);
        } catch (e) {
          setReady(false);
        }
      }, [apiPath, sessionId, swKey]);

      React.useEffect(() => {
        refresh();
        const id = setInterval(refresh, 5000);
        return () => clearInterval(id);
      }, [refresh]);

      const onClick = async () => {
        if (busy || !ready) return;
        setBusy(true);
        setError('');
        const next = !value;
        try {
          await postJson(apiPath + '/set', { sessionId, [swKey]: next });
          setValue(next);
          setTimeout(refresh, 300);
        } catch (e) {
          setError((e && e.message) || String(e));
          setTimeout(() => setError(''), 6000);
        } finally {
          setBusy(false);
        }
      };

      const icon = !ready ? '⏳' : error ? '⚠️' : value ? iconOn : iconOff;
      const label = !ready ? '未就绪' : value ? labelOn : labelOff;
      const title = error
        ? '切换失败：' + error
        : !ready
        ? sessionId
          ? '本会话尚未建立，稍后再试'
          : '还没有会话，稍后再试'
        : value
          ? titleOn
          : titleOff;

      return h(
        'button',
        {
          type: 'button',
          onClick,
          disabled: busy || !ready,
          title,
          'aria-label': label,
          style: Object.assign(
            {},
            switchBtnStyle,
            { minWidth: 28, padding: '0 6px', gap: 0 },
            busy || !ready ? { opacity: 0.55 } : null,
          ),
        },
        h('span', { style: { fontSize: 14 } }, icon),
      );
    }

    function QuietRunSwitch(props) {
      return h(SwitchButton, {
        apiPath: '/dsh-quiet-run',
        sessionId: props && props.sessionId,
        swKey: 'quiet',
        iconOn: '🔇',
        iconOff: '🔊',
        labelOn: '静默运行',
        labelOff: '可见运行',
        titleOn: '静默运行：启动游戏或编辑器时会挪到屏幕外，不挡你、不抢焦点。点击改为可见。',
        titleOff: '可见运行：允许窗口出现在前台。点击改回静默。',
      });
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

    // ---------- MCP tool switches / engine plugin switches ----------

    const GATE_ICONS = {
      // 机器人头（Godot 吉祥物轮廓）
      godot: h(
        'svg',
        { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('line', { x1: 12, y1: 2.6, x2: 12, y2: 5.6 }),
        h('circle', { cx: 12, cy: 2, r: 1 }),
        h('rect', { x: 4, y: 5.6, width: 16, height: 13.4, rx: 5 }),
        h('rect', { x: 7.6, y: 9.6, width: 3, height: 3, rx: 1, fill: 'currentColor', stroke: 'none' }),
        h('rect', { x: 13.4, y: 9.6, width: 3, height: 3, rx: 1, fill: 'currentColor', stroke: 'none' }),
        h('line', { x1: 9, y1: 15.6, x2: 15, y2: 15.6, opacity: 0.65 }),
      ),
      // 立方体 + 轨道环（三维建模）
      blender: h(
        'svg',
        { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M12 3.6 20 8v8l-8 4.4L4 16V8z' }),
        h('path', { d: 'M12 3.6V12l8 4M12 12 4 16', opacity: 0.7 }),
        h('circle', { cx: 12, cy: 12, r: 9.6, opacity: 0.25 }),
      ),
      unreal: h('span', { style: { fontSize: 10, fontWeight: 600, letterSpacing: 0.2 } }, 'UE'),
    };

    /**
     * MCP 工具开关（Godot / Blender / Unreal）。
     *
     * MCP 服务器的工具 schema 每一轮请求都要带，跟是否调用无关：
     * Godot 43 个工具约 3.3 万 token，Blender 9 个约 4 千。
     * 这里按会话隐藏工具声明（不影响进程、不需要重启），默认跟随预设。
     *
     * 按钮只显示「图标 + 开/关」：左键在显示/隐藏之间切换（手动覆盖），
     * 右键回到跟随预设的自动模式。手动覆盖时文字变琥珀色，自动时跟随前景色。
     */
    function McpGateSwitches(props) {
      const sessionId = props && props.sessionId;
      const [state, setState] = React.useState(null);
      const [busy, setBusy] = React.useState('');
      const [note, setNote] = React.useState('');

      const refresh = React.useCallback(async () => {
        try {
          const q = sessionId ? '?sessionId=' + encodeURIComponent(sessionId) : '';
          setState(await getJson('/dsh-mcp-gate/state' + q));
        } catch (e) {
          setState(null);
        }
      }, [sessionId]);

      React.useEffect(() => {
        refresh();
        const id = setInterval(refresh, 5000);
        return () => clearInterval(id);
      }, [refresh]);

      const ready = Boolean(state && state.ready);
      const preset = state && state.preset;
      const servers = (state && state.servers) || [];

      const send = async (server, next) => {
        if (busy) return;
        setBusy(server.id);
        setNote('');
        try {
          const r = await postJson('/dsh-mcp-gate/set', { sessionId, server: server.id, mode: next });
          setState(r);
          const mine = (r.servers || []).find((item) => item.id === server.id);
          const shown = mine ? mine.desired : false;
          setNote(server.label + '：' + (shown ? '本会话显示' : '本会话隐藏'));
          setTimeout(() => setNote(''), 4000);
          setTimeout(refresh, 800);
        } catch (e) {
          setNote('切换失败：' + ((e && e.message) || String(e)));
          setTimeout(() => setNote(''), 6000);
        } finally {
          setBusy('');
        }
      };

      if (!servers.length) {
        return h(
          'div',
          { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
          h('span', { style: { fontSize: 12, opacity: 0.7 } }, 'MCP 工具开关未就绪'),
        );
      }

      return h(
        'div',
        { style: { display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
        servers.map((server) => {
          const mode = server.mode || 'auto';
          const enabled = Boolean(server.enabled);
          const isBusy = busy === server.id;
          const text = enabled ? '开' : '关';
          const title =
            server.label +
            ' 占用 ' +
            (server.hint || '不少 token') +
            '。隐藏只影响本会话，不重启任何东西。当前预设：' +
            (preset || '未知') +
            '\n左键：' +
            (enabled ? '隐藏' : '显示') +
            '（手动）' +
            '\n右键：回到跟随预设的自动模式';
          return h(
            'button',
            {
              key: server.id,
              type: 'button',
              onClick: () => send(server, enabled ? 'off' : 'on'),
              onContextMenu: (event) => {
                if (event && typeof event.preventDefault === 'function') event.preventDefault();
                send(server, 'auto');
              },
              disabled: isBusy || !ready,
              title,
              style: Object.assign({}, switchBtnStyle, {
                opacity: isBusy || !ready ? 0.55 : 1,
                borderColor: enabled ? 'rgba(240,170,60,0.55)' : 'rgba(128,128,128,0.35)',
                color: mode === 'auto' ? 'inherit' : 'rgba(240,170,60,0.95)',
                padding: '0 7px',
                gap: 5,
              }),
            },
            h(
              'span',
              { style: { display: 'inline-flex', alignItems: 'center', opacity: enabled ? 1 : 0.4 } },
              GATE_ICONS[server.id] || '🧰',
            ),
            h('span', { style: { fontSize: 12, opacity: 0.9 } }, text),
          );
        }),
        note ? h('span', { style: { fontSize: 12, opacity: 0.75, whiteSpace: 'nowrap' } }, note) : null,
      );
    }

    function pluginStatusText(plugin) {
      if (!plugin || !plugin.installed) return '未安装';
      if (!plugin.enabled) return '已禁用';
      if (plugin.fiberPhase === 'failed') return '已启用但加载失败';
      if (plugin.fiberPhase === 'pending' || plugin.fiberPhase === 'loading') return '正在加载…';
      return '已启用';
    }

    /**
     * 引擎插件开关：Godot / Blender / Unreal / Unity。
     *
     * 这是插件本身的启用/禁用（与插件页同一套 pluginManager 逻辑），
     * 和上面的 MCP 工具开关不同：插件关掉就不会注册 MCP 服务器，
     * 本会话工具开关也随之为空。
     */
    function EnginePluginsButton(props) {
      const Portal = props && typeof props.useDocumentPortal === 'function' ? props.useDocumentPortal() : null;
      const [open, setOpen] = React.useState(false);
      const [state, setState] = React.useState(null);
      const [busy, setBusy] = React.useState('');
      const [note, setNote] = React.useState('');

      const load = React.useCallback(async () => {
        try {
          setState(await getJson('/dsh-native-shot/engines/state'));
        } catch (e) {
          setState({ ready: false, error: (e && e.message) || String(e), engines: [] });
        }
      }, []);

      React.useEffect(() => {
        if (!open) return;
        load();
        const id = setInterval(load, 8000);
        return () => clearInterval(id);
      }, [open, load]);

      React.useEffect(() => {
        if (!open) return;
        const onKey = (e) => {
          if (e.key === 'Escape') setOpen(false);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [open]);

      const toggle = async (engine) => {
        if (busy) return;
        setBusy(engine.id);
        setNote('');
        const next = !engine.plugin.enabled;
        try {
          const r = await postJson('/dsh-native-shot/engines/set', { engine: engine.id, enabled: next });
          if (r && r.ok === false) throw new Error(r.error || '切换失败');
          let text = engine.label + (next ? ' 已启用' : ' 已禁用');
          if (r && r.application === 'restart-required') text += '，需要重启 DSH';
          else if (r && r.application === 'overridden') text += '，但被更高优先级覆盖';
          setNote(text);
          setTimeout(() => setNote(''), 4000);
          await load();
        } catch (e) {
          setNote('切换失败：' + ((e && e.message) || String(e)));
          setTimeout(() => setNote(''), 6000);
        } finally {
          setBusy('');
        }
      };

      const ready = Boolean(state && state.ready);
      const engines = (state && state.engines) || [];
      const overlay = {
        position: 'fixed',
        inset: 0,
        zIndex: 2147483002,
        background: 'rgba(0,0,0,0.45)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
      };
      const card = {
        width: 440,
        maxWidth: '94vw',
        maxHeight: '80vh',
        overflow: 'auto',
        padding: 16,
        borderRadius: 12,
        border: '1px solid var(--dsw-alias-settings-card-stroke, rgba(128,128,128,0.35))',
        background: 'var(--dsw-alias-settings-card-fill, #1f2023)',
        color: 'var(--dsw-alias-label-primary, #f2f3f5)',
        boxShadow: '0 18px 60px rgba(0,0,0,0.5)',
        font: '13px/1.5 system-ui,sans-serif',
      };
      const row = {
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '10px 0',
      };

      const overlayNode = open
        ? h(
            'div',
            { style: overlay, onClick: () => setOpen(false) },
            h(
              'div',
              { style: card, onClick: (event) => event && event.stopPropagation && event.stopPropagation() },
              h('div', { style: { fontSize: 15, fontWeight: 600, marginBottom: 4 } }, '引擎插件开关'),
              h(
                'div',
                { style: { fontSize: 12, opacity: 0.72, marginBottom: 8 } },
                '启用/禁用 Godot / Blender / Unreal / Unity 的 MCP 插件。改动写入当前 profile，与插件页的开关相同；缺少的插件请先在插件页安装。插件启用后，输入框旁的 MCP 小开关决定本会话是否显示其工具（auto 跟随预设）。',
              ),
              !ready
                ? h(
                    'div',
                    { style: { fontSize: 12, opacity: 0.75, padding: '8px 0' } },
                    (state && state.error ? '读取失败：' + state.error : '正在读取插件状态…'),
                  )
                : null,
              engines.map((engine) => {
                const plugin = engine.plugin || {};
                const isBusy = busy === engine.id;
                const installed = Boolean(plugin.installed);
                const enabled = Boolean(plugin.enabled);
                return h(
                  'div',
                  { key: engine.id, style: row },
                  h(
                    'div',
                    { style: { flex: 1, minWidth: 0 } },
                    h('div', { style: { fontSize: 13, fontWeight: 500 } }, engine.label),
                    h(
                      'div',
                      { style: { fontSize: 11, opacity: 0.65, wordBreak: 'break-word' } },
                      (plugin.name ? plugin.name + ' · ' : '') + (engine.note || ''),
                    ),
                    h(
                      'div',
                      { style: { fontSize: 11, opacity: enabled ? 0.9 : 0.65 } },
                      pluginStatusText(plugin) + (plugin.version ? ' · v' + plugin.version : ''),
                    ),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      disabled: !installed || isBusy,
                      onClick: () => toggle(engine),
                      title: installed ? '启用或禁用这个引擎插件' : '未安装，先在插件页安装',
                      style: Object.assign({}, switchBtnStyle, {
                        opacity: !installed || isBusy ? 0.5 : 1,
                        borderColor: enabled ? 'rgba(240,170,60,0.55)' : 'rgba(128,128,128,0.35)',
                        padding: '0 10px',
                      }),
                    },
                    isBusy ? '处理中…' : !installed ? '未安装' : enabled ? '禁用' : '启用',
                  ),
                );
              }),
              note
                ? h(
                    'div',
                    { style: { fontSize: 12, opacity: 0.8, padding: '8px 0 0' } },
                    note,
                  )
                : null,
              h(
                'div',
                { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, paddingTop: 12 } },
                h(
                  'button',
                  { type: 'button', onClick: () => load(), style: Object.assign({}, switchBtnStyle, { padding: '0 10px' }) },
                  '刷新',
                ),
                h(
                  'button',
                  { type: 'button', onClick: () => setOpen(false), style: Object.assign({}, switchBtnStyle, { padding: '0 10px' }) },
                  '关闭',
                ),
              ),
            ),
          )
        : null;

      return h(
        'div',
        { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
        h(
          'button',
          {
            type: 'button',
            onClick: () => setOpen((value) => !value),
            title: '引擎插件开关：Godot / Blender / Unreal / Unity 的 MCP 插件启用状态',
            style: Object.assign({}, switchBtnStyle, { padding: '0 7px', gap: 5 }),
          },
          h('span', { style: { fontSize: 14 } }, '🧩'),
          h('span', { style: { fontSize: 12, opacity: 0.9 } }, '引擎'),
        ),
        note ? h('span', { style: { fontSize: 12, opacity: 0.75, whiteSpace: 'nowrap' } }, note) : null,
        overlayNode ? (Portal ? h(Portal, null, overlayNode) : overlayNode) : null,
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
        h(QuietRunSwitch, props),
        h(ShotButton, props),
        h(McpGateSwitches, props),
        h(NotifySwitch, props),
        h(EnginePluginsButton, props),
        h(rollupClient.__internals.RollupDock, props),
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

    // ===== merged subagent usage rollup client (from @local/subagent-usage-rollup 0.1.3) =====
    const rollupClient = (() => {
    const React = require('react')
    const h = React.createElement

    const NS = 'subagent-usage-rollup'
    const API = '/dsh-subagent-usage-rollup/rollup'
    const VIEW_ID = 'subagent-usage-rollup'
    const DOCK_ID = 'subagent-usage-rollup-dock'
    const POLL_MS = 2000

    const zh = {
      'tab.label': 'Token 汇总',
      'title': 'Token 汇总（含子代理）',
      'subtitle': '本会话及其全部后代子代理累计消耗的原始 Token；归因到根主会话。',
      'status.auto': '每 2 秒自动刷新',
      'status.stale': '刷新失败，显示上次数据',
      'status.loading': '正在读取 Token 用量…',
      'error.title': 'Token 汇总暂时不可用',
      'error.hint': '请确认插件已启用、页面已重新连接；错误码：',
      'error.NO_SESSION': '没有当前会话',
      'card.total': '含子代理总 Token',
      'card.main': '主会话自身',
      'card.subagents': '子代理合计',
      'card.subagentCount': '个本机子代理',
      'section.breakdown': '分项明细（原始 Token）',
      'col.target': '对象',
      'col.input': '输入（未缓存）',
      'col.cacheRead': '缓存读取',
      'col.cacheWrite': '缓存写入',
      'col.output': '输出',
      'col.total': '合计',
      'row.main': '主会话自身',
      'row.subagentTotal': '子代理合计',
      'row.grandTotal': '总计（含主会话）',
      'row.current': '当前会话',
      'row.error': '无法读取',
      'row.external': '外部执行 · 无本机用量',
      'row.externalShort': '外部执行',
      'row.unreadableShort': '无法读取',
      'mode.continuable': '可续聊',
      'mode.one-shot': '一次性',
      'mode.unknown': '未知模式',
      'mode.external': '外部执行',
      'empty.noSubagents': '当前会话暂无可计入的本机子代理；合计等于主会话自身。',
      'note.incomplete': '有 {n} 个分支无法读取，合计可能偏低。',
      'note.external': '另有 {n} 个外部执行子代理不拥有本机 Session，无法取得 Token 用量，未计入合计。',
      'note.rootTruncated': '未能定位到根主会话（父会话不可读），以下仅统计当前可到达的会话。',
      'note.own': '统计口径：每个会话只计自身事件里的 Provider 用量，与 Harness 的 tokenUsage 投影同规则（同一轮同一步重试覆盖、重试尝试累加）；输出已包含推理 Token。fork 子代理继承的父历史已排除，不重复计数。',
      'note.scope': '纯观察：不调用模型、不写入会话、不估算金额或单价。外部子代理与跨进程子代理不在本机统计范围内。',
      'note.refresh': '页面可见时每 2 秒刷新；子代理完成或新 usage 落盘后，下一次刷新即可看到变化。',
      'dock.subagentsFormat': '子代理 {value}',
      'dock.loading': '子代理 读取中…',
      'dock.error': '子代理 暂不可用',
      'dock.input': '输入（未缓存）',
      'dock.cacheRead': '缓存读取',
      'dock.cacheWrite': '缓存写入',
      'dock.output': '输出',
      'dock.totalShort': '合计',
      'dock.subAgentWord': '子代理',
    }

    const en = {
      'tab.label': 'Token rollup',
      'title': 'Token rollup (incl. subagents)',
      'subtitle': 'Raw tokens consumed by this session and all descendant subagents, attributed to the root main session.',
      'status.auto': 'Refreshes every 2 s',
      'status.stale': 'Refresh failed — showing last data',
      'status.loading': 'Reading token usage…',
      'error.title': 'Token rollup is unavailable',
      'error.hint': 'Check that the plugin is enabled and the page is connected. Error code: ',
      'error.NO_SESSION': 'No current session',
      'card.total': 'Total incl. subagents',
      'card.main': 'Main session only',
      'card.subagents': 'Subagent subtotal',
      'card.subagentCount': 'local subagents',
      'section.breakdown': 'Breakdown (raw tokens)',
      'col.target': 'Target',
      'col.input': 'Input (uncached)',
      'col.cacheRead': 'Cache read',
      'col.cacheWrite': 'Cache write',
      'col.output': 'Output',
      'col.total': 'Total',
      'row.main': 'Main session',
      'row.subagentTotal': 'Subagent subtotal',
      'row.grandTotal': 'Grand total (with main)',
      'row.current': 'Current session',
      'row.error': 'Unreadable',
      'row.external': 'External execution · no local usage',
      'row.externalShort': 'External',
      'row.unreadableShort': 'Unreadable',
      'mode.continuable': 'continuable',
      'mode.one-shot': 'one-shot',
      'mode.unknown': 'unknown mode',
      'mode.external': 'external',
      'empty.noSubagents': 'No countable local subagents in this session yet; the total equals the main session alone.',
      'note.incomplete': '{n} branch(es) could not be read, so the total may be low.',
      'note.external': '{n} external subagent(s) own no local Session, so their token usage is unavailable and excluded from the total.',
      'note.rootTruncated': 'The root main session could not be resolved (parent unreadable); only currently reachable sessions are counted.',
      'note.own': 'Accounting: each session counts only provider usage from its own events, using the same rules as Harness tokenUsage (same-turn/step retries replace, retried attempts add). Output already includes reasoning tokens. Parent history inherited by forked subagents is excluded, so nothing is double-counted.',
      'note.scope': 'Observe-only: no model calls, no session writes, no prices or cost estimates. External and cross-process subagents are outside this local tally.',
      'note.refresh': 'Refreshes every 2 s while the page is visible; new usage or a finished subagent appears on the next refresh.',
      'dock.subagentsFormat': 'subagents {value}',
      'dock.loading': 'subagents loading…',
      'dock.error': 'subagents unavailable',
      'dock.input': 'Input (uncached)',
      'dock.cacheRead': 'Cache read',
      'dock.cacheWrite': 'Cache write',
      'dock.output': 'Output',
      'dock.totalShort': 'Total',
      'dock.subAgentWord': 'subagents',
    }

    let boundTranslate = key => key

    const STYLE = `
.sur-page{flex:1 0 auto;padding:24px 16px 48px;color:var(--dsw-alias-label-primary)}
.sur-inner{width:100%;max-width:var(--dsh-chat-content-width,720px);margin:0 auto;display:flex;flex-direction:column;gap:20px;font-size:var(--dsh-content-font-size,14px);line-height:22px}
.sur-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap}
.sur-title{margin:0;font-size:calc(var(--dsh-content-font-size,14px) + 2px);line-height:24px;font-weight:600}
.sur-sub{margin:4px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);max-width:560px}
.sur-pill{display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 10px;border:0.5px solid var(--dsw-alias-settings-card-stroke);border-radius:999px;background:var(--dsw-alias-settings-card-fill);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:16px;white-space:nowrap}
.sur-pill[data-tone="warn"]{color:var(--dsw-alias-state-warning-primary,var(--dsw-alias-label-secondary))}
.sur-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-business-primary);flex:none}
.sur-dot[data-idle="true"]{background:var(--dsw-alias-state-idle-primary)}
.sur-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.sur-card{display:flex;flex-direction:column;gap:6px;min-width:0;padding:12px 16px;border:0.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill)}
.sur-label{font-size:12px;line-height:16px;color:var(--dsw-alias-label-secondary)}
.sur-value{font-size:calc(var(--dsh-content-font-size,14px) + 6px);line-height:26px;font-weight:600;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.sur-cardSub{font-size:12px;line-height:16px;color:var(--dsw-alias-label-secondary)}
.sur-section{display:flex;flex-direction:column;gap:10px}
.sur-h3{margin:0;font-size:var(--dsh-content-font-size-secondary,13px);line-height:20px;font-weight:600}
.sur-tableWrap{overflow-x:auto;border:0.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill)}
.sur-table{width:100%;border-collapse:collapse;font-size:var(--dsh-content-font-size-secondary,13px);line-height:20px}
.sur-table th,.sur-table td{padding:9px 12px;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.sur-table th:first-child,.sur-table td:first-child{text-align:left;white-space:normal;min-width:150px}
.sur-table thead th{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary);border-bottom:0.5px solid var(--dsw-alias-settings-card-stroke)}
.sur-table tbody tr+tr td{border-top:0.5px solid var(--dsw-alias-settings-card-stroke)}
.sur-table tr[data-role="main"] td{font-weight:600}
.sur-table tr[data-role="total"] td{font-weight:600;background:var(--dsw-alias-bg-layer-2)}
.sur-table tr[data-role="subtotal"] td{color:var(--dsw-alias-label-secondary)}
.sur-table tr[data-error="true"] td{color:var(--dsw-alias-label-secondary)}
.sur-target{display:flex;flex-direction:column;gap:1px;min-width:0}
.sur-targetName{display:flex;align-items:center;gap:6px;min-width:0}
.sur-targetText{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:320px}
.sur-targetMeta{font-size:12px;line-height:16px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:340px}
.sur-tag{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px;font-weight:500;flex:none}
.sur-tag[data-tone="accent"]{color:var(--dsw-alias-state-business-primary)}
.sur-tag[data-tone="warn"]{color:var(--dsw-alias-state-warning-primary,var(--dsw-alias-label-secondary))}
.sur-muted{color:var(--dsw-alias-label-secondary)}
.sur-notes{display:flex;flex-direction:column;gap:6px}
.sur-note{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.sur-warn{margin:0;padding:8px 12px;border-radius:var(--dsw-radius-lg,10px);border:0.5px solid var(--dsw-alias-settings-card-stroke);background:var(--dsw-alias-settings-card-fill);color:var(--dsw-alias-state-warning-primary,var(--dsw-alias-label-primary));font-size:12px;line-height:18px}
.sur-empty{display:flex;flex-direction:column;align-items:center;gap:8px;padding:36px 24px;border:0.5px dashed var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);text-align:center}
.sur-emptyTitle{font-size:var(--dsh-content-font-size-secondary,13px);line-height:20px;font-weight:600}
.sur-emptyHint{margin:0;max-width:440px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.sur-dock{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;min-width:0;max-width:100%;padding:1px 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:12px;line-height:16px;font-weight:400;font-variant-numeric:tabular-nums;white-space:nowrap}
.sur-dock .sur-dockText{display:inline-block;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0;margin:0;border:none;background:transparent;color:inherit;font-family:inherit;font-style:normal;font-weight:400;font-size:12px;line-height:16px}
`

    function isNum(value) {
      return typeof value === 'number' && Number.isFinite(value)
    }

    /** Exact raw integer with thousands separators (deterministic across locales). */
    function formatInt(value) {
      if (!isNum(value)) return '—'
      const rounded = Math.round(value)
      return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    }

    /**
     * Compact subagent token count for the composer dock:
     *   870 -> "870 tok", 1000 -> "1K tok", 1500 -> "1.5K tok",
     *   127000000 -> "127M tok", 0 -> "0 tok".
     * At most one decimal with no trailing ".0"; a space always separates the
     * magnitude suffix from "tok", and the suffixes are uppercase K/M/B.
     */
    function formatSubagentTokens(value) {
      if (!isNum(value) || value <= 0) return '0 tok'
      if (value < 1000) return String(Math.round(value)) + ' tok'
      const oneDecimal = (scaled) => String(Math.round(scaled * 10) / 10)
      // Rounding-aware thresholds promote 999.95K -> 1M tok and 999.95M -> 1B tok.
      if (value < 999950) return oneDecimal(value / 1000) + 'K tok'
      if (value < 999950000) return oneDecimal(value / 1000000) + 'M tok'
      return oneDecimal(value / 1000000000) + 'B tok'
    }

    function usageOrNull(value) {
      if (!value || typeof value !== 'object') return null
      if (!isNum(value.totalTokens)) return null
      return value
    }

    function tt(t, key) {
      const value = t(key)
      return typeof value === 'string' && value.length > 0 ? value : key
    }

    function modeLabel(t, mode) {
      const key = 'mode.' + String(mode || 'unknown')
      const value = tt(t, key)
      return value === key ? String(mode || '') : value
    }

    function shortId(id) {
      const text = String(id || '')
      return text.length <= 12 ? text : text.slice(0, 6) + '…' + text.slice(-4)
    }

    function nodeTitle(node) {
      const parts = []
      if (node.name) parts.push(node.name)
      if (node.label && node.label !== node.name) parts.push(node.label)
      parts.push(node.id)
      return parts.join(' · ')
    }

    function nodeDisplayName(node, t) {
      if (node.role === 'main') return tt(t, 'row.main')
      if (node.name) return node.name
      if (node.label) return node.label
      return tt(t, 'dock.subAgentWord') + ' ' + shortId(node.id)
    }

    function usageDetailLine(usage, t) {
      const u = usage || { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 0 }
      return [
        tt(t, 'dock.input') + ' ' + formatInt(u.inputTokens),
        tt(t, 'dock.cacheRead') + ' ' + formatInt(u.cacheReadTokens),
        tt(t, 'dock.cacheWrite') + ' ' + formatInt(u.cacheWriteTokens),
        tt(t, 'dock.output') + ' ' + formatInt(u.outputTokens),
        tt(t, 'dock.totalShort') + ' ' + formatInt(u.totalTokens),
      ].join(' · ')
    }

    /** Hover-only detail for the dock: subagent totals only; the visible line stays short. */
    function dockTooltip(data, t, stale, staleCode) {
      const lines = []
      const subs = data.totals && data.totals.subagents
      const count = String((data.counts && data.counts.subagents) || 0)
      if (stale) lines.push(tt(t, 'status.stale') + (staleCode ? ' (' + staleCode + ')' : ''))
      lines.push(tt(t, 'card.subagents') + ' (' + count + '): ' + usageDetailLine(subs, t))
      return lines.join('\n')
    }

    /**
     * The composer dock shows ONLY the subagent subtotal, e.g. "子代理 870 tok".
     * No grand total, no main-session figure, no split explanation in the visible line.
     * The detail tab (RollupView) keeps all figures and is unchanged.
     */
    function dockSummary(data, t) {
      const subs = usageOrNull(data.totals && data.totals.subagents) || { totalTokens: 0 }
      const value = isNum(subs.totalTokens) ? Math.max(0, subs.totalTokens) : 0
      const template = tt(t, 'dock.subagentsFormat')
      return { text: template.replace('{value}', formatSubagentTokens(value)) }
    }

    /** Shared read-only polling hook; one request in flight at a time. */
    function useRollup(sessionId) {
      const [state, setState] = React.useState({ status: 'loading', data: null, error: null })
      React.useEffect(() => {
        let cancelled = false
        let inFlight = false
        let timer = null
        setState({ status: 'loading', data: null, error: null })
        if (!sessionId) {
          setState({ status: 'error', data: null, error: 'NO_SESSION' })
          return undefined
        }
        const load = async () => {
          if (cancelled || inFlight) return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          inFlight = true
          try {
            const res = await fetch(API + '?sessionId=' + encodeURIComponent(sessionId), { cache: 'no-store' })
            let body = null
            try { body = await res.json() } catch (error) { body = null }
            if (cancelled) return
            if (!res.ok || !body || body.ok !== true) {
              const code = (body && typeof body.error === 'string' && body.error) || ('HTTP_' + res.status)
              setState(prev => prev.data
                ? { status: 'stale', data: prev.data, error: code }
                : { status: 'error', data: null, error: code })
              return
            }
            setState({ status: 'ok', data: body, error: null })
          } catch (error) {
            if (cancelled) return
            setState(prev => prev.data
              ? { status: 'stale', data: prev.data, error: 'NETWORK' }
              : { status: 'error', data: null, error: 'NETWORK' })
          } finally {
            inFlight = false
          }
        }
        void load()
        timer = setInterval(() => { void load() }, POLL_MS)
        const onVisible = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'visible') void load()
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
        return () => {
          cancelled = true
          if (timer !== null) clearInterval(timer)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
        }
      }, [sessionId])
      return state
    }

    function getSessionId(props) {
      if (props && typeof props.sessionId === 'string' && props.sessionId.length > 0) return props.sessionId
      if (props && props.session && typeof props.session.id === 'string') return props.session.id
      return ''
    }

    function StatusPill({ t, state, anyRunning }) {
      if (state.status === 'stale') {
        return h('span', { className: 'sur-pill', 'data-tone': 'warn', role: 'status' },
          h('i', { className: 'sur-dot', 'data-idle': 'true', 'aria-hidden': true }),
          tt(t, 'status.stale') + ' (' + String(state.error || '') + ')')
      }
      if (state.status !== 'ok') return null
      return h('span', { className: 'sur-pill', role: 'status' },
        h('i', { className: 'sur-dot', 'data-idle': anyRunning ? 'false' : 'true', 'aria-hidden': true }),
        tt(t, 'status.auto'))
    }

    function ErrorBlock({ t, code }) {
      return h('div', { className: 'sur-empty', role: 'alert' },
        h('span', { className: 'sur-emptyTitle' }, tt(t, 'error.title')),
        h('p', { className: 'sur-emptyHint' }, tt(t, 'error.hint') + String(code || 'UNKNOWN')))
    }

    function Cells({ usage }) {
      if (!usage) {
        return [
          h('td', { key: 'i' }, '—'),
          h('td', { key: 'cr' }, '—'),
          h('td', { key: 'cw' }, '—'),
          h('td', { key: 'o' }, '—'),
          h('td', { key: 't' }, '—'),
        ]
      }
      return [
        h('td', { key: 'i' }, formatInt(usage.inputTokens)),
        h('td', { key: 'cr' }, formatInt(usage.cacheReadTokens)),
        h('td', { key: 'cw' }, formatInt(usage.cacheWriteTokens)),
        h('td', { key: 'o' }, formatInt(usage.outputTokens)),
        h('td', { key: 't' }, formatInt(usage.totalTokens)),
      ]
    }

    function TargetCell({ node, t }) {
      const isMain = node.role === 'main'
      const isCurrent = node.id === node.currentId
      const indent = isMain ? 0 : Math.max(0, (node.depth || 1) - 1) * 16
      const primary = nodeDisplayName(node, t)
      const metaParts = []
      if (!isMain) {
        if (node.error) metaParts.push(tt(t, 'row.unreadableShort'))
        else if (node.external) metaParts.push(tt(t, 'row.externalShort'))
        else metaParts.push(modeLabel(t, node.mode))
        metaParts.push(shortId(node.id))
      }
      return h('td', { title: nodeTitle(node) },
        h('div', { className: 'sur-target', style: { paddingLeft: indent + 'px' } },
          h('div', { className: 'sur-targetName' },
            h('span', { className: 'sur-targetText' }, primary),
            isCurrent ? h('span', { className: 'sur-tag', 'data-tone': 'accent' }, tt(t, 'row.current')) : null,
            node.error ? h('span', { className: 'sur-tag', 'data-tone': 'warn' }, tt(t, 'row.error')) : null),
          metaParts.length > 0 ? h('span', { className: 'sur-targetMeta' }, metaParts.join(' · ')) : null))
    }

    function RollupView(props) {
      const t = typeof props.t === 'function' ? props.t : boundTranslate
      const sessionId = getSessionId(props)
      const state = useRollup(sessionId)
      const data = state.data

      const header = h('div', { className: 'sur-head' },
        h('div', null,
          h('h2', { className: 'sur-title' }, tt(t, 'title')),
          h('p', { className: 'sur-sub' }, tt(t, 'subtitle'))),
        (() => {
          const runningNodes = data && Array.isArray(data.nodes) ? data.nodes.filter(node => node.activity === 'running').length : 0
          return h(StatusPill, { t, state, anyRunning: runningNodes > 0 })
        })())

      if (!data) {
        return h('div', { className: 'sur-page' },
          h('style', { key: 'style' }, STYLE),
          h('div', { className: 'sur-inner' },
            header,
            state.status === 'error'
              ? h(ErrorBlock, { t, code: state.error })
              : h('div', { className: 'sur-empty' },
                  h('span', { className: 'sur-emptyTitle' }, tt(t, 'status.loading')))))
      }

      const totals = data.totals || {}
      const main = usageOrNull(totals.main) || { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 0 }
      const subs = usageOrNull(totals.subagents) || { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 0 }
      const all = usageOrNull(totals.all) || main
      const counts = data.counts || {}
      const nodes = Array.isArray(data.nodes) ? data.nodes : []
      const rootNode = nodes.find(node => node.role === 'main') || null
      const subNodes = nodes.filter(node => node.role === 'subagent')
      const hasSubagents = subNodes.length > 0
      const anyRunning = nodes.some(node => node.activity === 'running')

      const cards = h('div', { className: 'sur-grid' },
        h('div', { className: 'sur-card' },
          h('span', { className: 'sur-label' }, tt(t, 'card.total')),
          h('span', { className: 'sur-value' }, formatInt(all.totalTokens))),
        h('div', { className: 'sur-card' },
          h('span', { className: 'sur-label' }, tt(t, 'card.main')),
          h('span', { className: 'sur-value' }, formatInt(main.totalTokens))),
        h('div', { className: 'sur-card' },
          h('span', { className: 'sur-label' }, tt(t, 'card.subagents')),
          h('span', { className: 'sur-value' }, formatInt(subs.totalTokens)),
          h('span', { className: 'sur-cardSub' }, String(counts.subagents || 0) + ' ' + tt(t, 'card.subagentCount'))))

      const headRow = h('thead', null,
        h('tr', null,
          h('th', { scope: 'col' }, tt(t, 'col.target')),
          h('th', { scope: 'col' }, tt(t, 'col.input')),
          h('th', { scope: 'col' }, tt(t, 'col.cacheRead')),
          h('th', { scope: 'col' }, tt(t, 'col.cacheWrite')),
          h('th', { scope: 'col' }, tt(t, 'col.output')),
          h('th', { scope: 'col' }, tt(t, 'col.total'))))

      const bodyRows = []
      if (rootNode) {
        bodyRows.push(h('tr', { key: 'main', 'data-role': 'main' },
          h(TargetCell, { node: { ...rootNode, currentId: data.currentId }, t }),
          h(Cells, { usage: usageOrNull(rootNode.usage) })))
      }
      for (const node of subNodes) {
        bodyRows.push(h('tr', {
          key: 'sub-' + node.id,
          'data-error': String(node.error !== undefined),
        },
          h(TargetCell, { node: { ...node, currentId: data.currentId }, t }),
          h(Cells, { usage: usageOrNull(node.usage) })))
      }
      if (hasSubagents) {
        bodyRows.push(h('tr', { key: 'subtotal', 'data-role': 'subtotal' },
          h('td', null, tt(t, 'row.subagentTotal')),
          h(Cells, { usage: subs })))
      }
      bodyRows.push(h('tr', { key: 'grand', 'data-role': 'total' },
        h('td', null, tt(t, 'row.grandTotal')),
        h(Cells, { usage: all })))

      const table = h('section', { className: 'sur-section' },
        h('h3', { className: 'sur-h3' }, tt(t, 'section.breakdown')),
        h('div', { className: 'sur-tableWrap' },
          h('table', { className: 'sur-table' }, headRow, h('tbody', null, ...bodyRows))),
        !hasSubagents ? h('p', { className: 'sur-note' }, tt(t, 'empty.noSubagents')) : null)

      const notes = []
      if (data.incomplete) {
        const unreadable = nodes.filter(node => typeof node.error === 'string')
        notes.push(h('p', { key: 'incomplete', className: 'sur-warn', role: 'status' },
          tt(t, 'note.incomplete').replace('{n}', String(counts.unreadable || unreadable.length))
          + (unreadable.length > 0 ? ' ' + unreadable.map(node => shortId(node.id)).join(', ') : '')))
      }
      if ((counts.external || 0) > 0) {
        notes.push(h('p', { key: 'external', className: 'sur-warn' }, tt(t, 'note.external').replace('{n}', String(counts.external))))
      }
      if (data.rootTruncated) notes.push(h('p', { key: 'root', className: 'sur-warn' }, tt(t, 'note.rootTruncated')))
      notes.push(h('p', { key: 'own', className: 'sur-note' }, tt(t, 'note.own')))
      notes.push(h('p', { key: 'refresh', className: 'sur-note' }, tt(t, 'note.refresh')))
      notes.push(h('p', { key: 'scope', className: 'sur-note' }, tt(t, 'note.scope')))

      return h('div', { className: 'sur-page' },
        h('style', { key: 'style' }, STYLE),
        h('div', { className: 'sur-inner' },
          header,
          cards,
          table,
          h('div', { className: 'sur-notes' }, ...notes)))
    }

    // 1.17.3-1.17.5: the dock is normally rendered without RollupView, so its
    // stylesheet is not in the DOM. Keep all critical declarations inline on
    // the outer dock AND on the actual text span, so host composer/dock or
    // StatsPills font rules cannot override the 12px helper text by cascade.
    const DOCK_ROOT_STYLE = {
      display: 'inline-flex', alignItems: 'center', gap: '6px', boxSizing: 'border-box',
      minWidth: 0, maxWidth: '100%', padding: '1px 8px', margin: 0, border: 'none',
      borderRadius: 'var(--dsw-radius-sm)', background: 'transparent',
      color: 'var(--dsw-alias-label-tertiary)', fontFamily: 'inherit', fontStyle: 'normal',
      fontSize: '12px', fontWeight: 400, lineHeight: '16px',
      fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap',
    }
    const DOCK_TEXT_STYLE = {
      display: 'inline-block', minWidth: 0, padding: 0, margin: 0, border: 'none',
      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      background: 'transparent', color: 'inherit', fontFamily: 'inherit', fontStyle: 'normal',
      fontSize: '12px', fontWeight: 400, lineHeight: '16px',
    }

    function RollupDock(props) {
      const t = typeof props.t === 'function' ? props.t : boundTranslate
      const sessionId = getSessionId(props)
      const state = useRollup(sessionId)
      const data = state.data
      if (!data) {
        const failed = state.status === 'error'
        const text = failed ? tt(t, 'dock.error') : tt(t, 'dock.loading')
        return h('span', {
          className: 'sur-dock',
          'data-composer-stat': DOCK_ID,
          role: 'status',
          style: DOCK_ROOT_STYLE,
          title: failed ? String(state.error || 'UNKNOWN') : undefined,
        },
          h('style', { key: 'style' }, STYLE),
          h('span', { className: 'sur-dockText', style: DOCK_TEXT_STYLE }, text))
      }
      const summary = dockSummary(data, t)
      const stale = state.status === 'stale'
      return h('span', {
        className: 'sur-dock',
        'data-composer-stat': DOCK_ID,
        role: 'status',
        style: DOCK_ROOT_STYLE,
        title: dockTooltip(data, t, stale, state.error),
      },
        h('style', { key: 'style' }, STYLE),
        h('span', { className: 'sur-dockText', style: DOCK_TEXT_STYLE }, summary.text))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'subagent-usage-rollup: dictionaries')
        const t = ctx.locale.bind(NS)
        boundTranslate = t
        ctx.effect(() => ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: VIEW_ID,
          order: 35,
          locale: NS,
          label: () => t('tab.label'),
        }, RollupView)), 'subagent-usage-rollup: view')
        ctx.effect(() => ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: DOCK_ID,
          order: 20,
        }, RollupDock)), 'subagent-usage-rollup: dock')
      },
      __internals: {
        NS, API, VIEW_ID, DOCK_ID, POLL_MS,
        zh, en, STYLE, formatInt, formatSubagentTokens, dockSummary, dockTooltip, nodeDisplayName, modeLabel, usageDetailLine, RollupView, RollupDock,
      },
    }
    })();

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'dsh-native-shot-quiet', order: 4 },
            QuietRunSwitch,
          ),
        );
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'dsh-native-shot', order: 5 },
            ShotButton,
          ),
        );
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'dsh-native-shot-mcp-gate', order: 6 },
            McpGateSwitches,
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
            { name: 'conversation.composer.dock', id: 'dsh-native-shot-engines', order: 8 },
            EnginePluginsButton,
          ),
        );
        ctx.slots.inject('conversation.input.dock', () =>
          ctx.slots.register(
            { name: 'conversation.input.dock', id: 'dsh-native-shot-hero', order: 30 },
            HeroDockRow,
          ),
        );
        rollupClient.apply(ctx);
      },
      __internals: {
        ...rollupClient.__internals,
        HeroDockRow,
      },
    };
  },
});
