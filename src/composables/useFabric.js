/**
 * useFabric — the Fabric.js dual-canvas editor core, ported from assets/js/designer.js.
 *
 * Owns two fabric.Canvas instances (front / back), the mockup loading + tint,
 * layout refit math, touch gestures, the tool operations (add text, upload
 * image, delete, text props) and design serialization. Exposes a reactive
 * `state` for Vue components to render, plus imperative methods.
 *
 * Porting notes — the following are deliberate bug fixes, do NOT "clean up":
 *  - remove `hidden` from the <canvas> BEFORE `new fabric.Canvas`
 *  - force wrapperEl position:absolute + translate(-50%,-50%) centering
 *  - enableRetinaScaling:false (Fabric 5 HiDPI click-hit bug)
 *  - toggle visibility on `.canvas-container`, never the inner canvas `hidden`
 *  - the triple-pass scheduleRefit / aggressiveRefit timings
 *  - sameOrigin + crossOrigin + try/catch around toDataURL / applyFilters
 */
import { reactive } from 'vue';
import { fabric } from 'fabric';

const SIDES = ['front', 'back'];
const MAX_INTERNAL_DIM = 2000;
const ZOOM_MIN = 1;
const ZOOM_MAX = 4;
const FONT_MIN = 8;
const FONT_MAX = 600;
const OBJ_SCALE_MIN = 0.05;
const OBJ_SCALE_MAX = 20;

// Touch-friendly selection handles — applied on the prototype ONCE, before any
// `new fabric.Canvas`, so every canvas inherits them (designer.js:38-47).
let prototypeDefaultsApplied = false;
function applyGlobalFabricDefaults() {
  if (prototypeDefaultsApplied) {
    return;
  }
  prototypeDefaultsApplied = true;
  const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  fabric.Object.prototype.cornerSize = coarse ? 28 : 12;
  fabric.Object.prototype.touchCornerSize = coarse ? 36 : 24;
  fabric.Object.prototype.borderColor = '#1a73e8';
  fabric.Object.prototype.cornerColor = '#1a73e8';
  fabric.Object.prototype.cornerStrokeColor = '#1a73e8';
  fabric.Object.prototype.transparentCorners = false;
  fabric.Object.prototype.padding = coarse ? 6 : 2;
}

function raf(fn) {
  return (window.requestAnimationFrame || ((f) => setTimeout(f, 16)))(fn);
}

function isMobile() {
  return typeof matchMedia === 'function' && matchMedia('(max-width: 900px)').matches;
}

function isTextObject(obj) {
  return !!obj && (obj.type === 'i-text' || obj.type === 'text' || obj.type === 'textbox');
}

function clampFont(n) {
  return Math.max(FONT_MIN, Math.min(FONT_MAX, Math.round(n)));
}

// Step grows with the size so A−/A+ feel the same at 12px and at 200px.
function fontStep(size) {
  if (size < 24) {
    return 1;
  }
  if (size < 48) {
    return 2;
  }
  if (size < 120) {
    return 4;
  }
  return 8;
}

function normalizeColor(value) {
  if (!value || typeof value !== 'string') {
    return '';
  }
  if (value.charAt(0) === '#' && value.length === 7) {
    return value;
  }
  const tmp = document.createElement('div');
  tmp.style.color = value;
  document.body.appendChild(tmp);
  const rgb = getComputedStyle(tmp).color;
  document.body.removeChild(tmp);
  const m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(rgb);
  if (!m) {
    return '';
  }
  const toHex = (n) => {
    const h = parseInt(n, 10).toString(16);
    return h.length === 1 ? '0' + h : h;
  };
  return '#' + toHex(m[1]) + toHex(m[2]) + toHex(m[3]);
}

export function useFabric() {
  applyGlobalFabricDefaults();

  const canvases = { front: null, back: null };

  // DOM refs supplied by CanvasStage via setElements().
  const els = { wrap: null, front: null, back: null };

  let config = null;

  const state = reactive({
    activeSide: 'front',
    availableSides: ['front'],
    mockupFrontUrl: '',
    hasSelection: false,
    selectionIsText: false,
    sideCounts: { front: 0, back: 0 },
    outOfBounds: false,
    // Per side: the design in cm ({ w, h }, null without one), the print size it
    // falls in ({ slug, label, w, h, anchor, price, … } — the starting size when
    // there is no design, null when the product has none) and which sizes it can
    // be scaled to ({ mic: true, … }).
    designCm: { front: null, back: null },
    printSizes: { front: null, back: null },
    reachable: { front: {}, back: {} },
    // The active side's printable zone in cm, and the garment size it is drawn for.
    zoneCm: null,
    garmentSize: '',
    zoomVisible: false,
    isMobile: isMobile(),
    status: '',
    // Mirror of the active text object's props for two-way control binding.
    text: {
      value: '',
      fill: '#111111',
      fontSize: 48,
      fontFamily: 'Arial',
      textAlign: 'left',
      bold: false,
      italic: false,
      underline: false,
    },
  });

  // Tiny event bus so EditorShell can react to canvas events (mobile sheets etc.)
  const listeners = {};
  function on(name, cb) {
    (listeners[name] = listeners[name] || []).push(cb);
    return () => {
      listeners[name] = (listeners[name] || []).filter((f) => f !== cb);
    };
  }
  function emit(name, payload) {
    (listeners[name] || []).forEach((f) => f(payload));
  }

  function say(msg) {
    state.status = msg || '';
  }
  function activeCanvas() {
    return canvases[state.activeSide];
  }
  function sameOrigin(url) {
    try {
      return new URL(url, window.location.href).origin === window.location.origin;
    } catch (e) {
      return true;
    }
  }

  // ---- mockup aspect tracking (--pd-mockup-aspect on the wrap) ----
  const mockupAspect = { front: null, back: null };
  function applyMockupAspectToWrap(side) {
    if (!els.wrap) {
      return;
    }
    const aspect = mockupAspect[side];
    if (aspect) {
      els.wrap.style.setProperty('--pd-mockup-aspect', aspect);
    }
  }

  // ==========================================================================
  // Canvas init
  // ==========================================================================

  function canvasElFor(side) {
    return side === 'front' ? els.front : els.back;
  }

  function applyContainerVisibility(side) {
    const canvasEl = canvasElFor(side);
    if (!canvasEl) {
      return;
    }
    canvasEl.hidden = false;
    canvasEl.removeAttribute('hidden');
    const container =
      canvasEl.parentNode &&
      canvasEl.parentNode.classList &&
      canvasEl.parentNode.classList.contains('canvas-container')
        ? canvasEl.parentNode
        : canvasEl;
    container.style.display = side === state.activeSide ? '' : 'none';
  }

  function initCanvasForSide(side) {
    const canvasEl = canvasElFor(side);
    if (!canvasEl) {
      console.error('[PD] Canvas element pentru "' + side + '" nu există în DOM.');
      return;
    }
    // CRITICAL: drop `hidden` before Fabric init (designer.js:204-209).
    canvasEl.hidden = false;
    canvasEl.removeAttribute('hidden');

    const c = new fabric.Canvas(canvasEl, {
      preserveObjectStacking: true,
      backgroundColor: '#fff',
      enableRetinaScaling: false,
    });
    c.pdSide = side;
    attachTouchGestures(c);

    if (c.wrapperEl) {
      c.wrapperEl.style.position = 'absolute';
      c.wrapperEl.style.top = '50%';
      c.wrapperEl.style.left = '50%';
      c.wrapperEl.style.transform = 'translate(-50%, -50%)';
    }

    applyContainerVisibility(side);

    c.setDimensions({ width: config.canvas.width, height: config.canvas.height });

    if (els.wrap && !els.wrap.style.getPropertyValue('--pd-mockup-aspect')) {
      els.wrap.style.setProperty('--pd-mockup-aspect', config.canvas.width + ' / ' + config.canvas.height);
    }

    c.on('selection:created', onSelection);
    c.on('selection:updated', onSelection);
    c.on('selection:cleared', () => {
      state.hasSelection = false;
      state.selectionIsText = false;
      emit('selectionCleared');
    });
    c.on('text:editing:entered', () => {
      if (!isMobile()) {
        return;
      }
      document.documentElement.classList.add('pd-text-editing');
      emit('textEditEnter');
    });
    c.on('text:editing:exited', () => {
      if (!isMobile()) {
        return;
      }
      document.documentElement.classList.remove('pd-text-editing');
      scheduleRefit();
      emit('textEditExit');
    });
    c.on('object:added', (e) => {
      updateSideCount(side);
      const t = e && e.target;
      if (isUserObject(t)) {
        // Clip fresh objects to the zone, and keep the guide on top of them.
        if (!t.clipPath || !t.clipPath.pdClip) {
          const clip = makeClipRect(side);
          if (clip) {
            t.clipPath = clip;
          }
        }
        const b = boundaryOf(side);
        if (b) {
          c.bringToFront(b);
        }
      }
      if (isUserObject(t)) {
        designChanged(side);
      }
    });
    c.on('object:removed', (e) => {
      updateSideCount(side);
      if (isUserObject(e && e.target)) {
        designChanged(side);
      }
    });
    // Live size, price and warning while the customer works on the design.
    c.on('object:moving', (e) => {
      snapToCenter(c, e && e.target);
      designChanged(side);
    });
    c.on('object:scaling', () => designChanged(side));
    c.on('object:rotating', () => designChanged(side));
    // Corner-drag on a text object leaves scaleX/scaleY != 1, so the "Mărime"
    // control and the printed size would drift apart. Fold the scale back into
    // fontSize once the drag settles.
    c.on('object:modified', (e) => {
      bakeTextScale(e && e.target);
      designChanged(side);
    });
    c.on('text:changed', () => designChanged(side));
    c.on('after:render', () => drawCenterGuide(c));
    c.on('mouse:up', () => clearCenterGuide(c));

    canvases[side] = c;

    const url = side === 'front' ? config.product.mockup_front_url : config.product.mockup_back_url;
    if (url) {
      loadMockupForSide(side, url);
    } else {
      refreshPrintArea(side);
      c.renderAll();
    }
  }

  function loadMockupForSide(side, url) {
    if (side === 'front') {
      state.mockupFrontUrl = url || '';
    }
    const native = new Image();
    if (!sameOrigin(url)) {
      native.crossOrigin = 'anonymous';
    }
    native.onload = function () {
      const c = canvases[side];
      if (!c) {
        return;
      }
      const nw = native.naturalWidth;
      const nh = native.naturalHeight;
      if (!nw || !nh) {
        console.error('[PD] Mockup ' + side + ' invalid:', url);
        say('Mockup invalid.');
        c.renderAll();
        return;
      }
      const cap = Math.min(MAX_INTERNAL_DIM / nw, MAX_INTERNAL_DIM / nh, 1);
      const w = Math.round(nw * cap);
      const h = Math.round(nh * cap);
      c.setDimensions({ width: w, height: h });

      mockupAspect[side] = w + ' / ' + h;
      if (side === state.activeSide) {
        applyMockupAspectToWrap(side);
      }

      const fImg = new fabric.Image(native, {
        left: 0,
        top: 0,
        scaleX: cap,
        scaleY: cap,
        originX: 'left',
        originY: 'top',
        selectable: false,
        evented: false,
        hoverCursor: 'default',
        excludeFromExport: true,
      });
      fImg.pdMockup = true;
      c.add(fImg);
      c.sendToBack(fImg);

      detectDarkMockup(side, native);
      // Canvas dims are now final for this mockup — (re)draw the zone + re-clip.
      refreshPrintArea(side);

      if (side === state.activeSide) {
        fitCanvasToWrap(w, h);
        scheduleRefit();
      }
      c.renderAll();
      observeWrap();
    };
    native.onerror = function () {
      console.error('[PD] Mockup ' + side + ' n-a putut fi încărcat:', url);
      say('Mockup nu s-a putut încărca. Verifică consola.');
      if (canvases[side]) {
        canvases[side].renderAll();
      }
    };
    native.src = url;
  }

  // ==========================================================================
  // Mockup swap (per-color variation): replace the mockup image without losing
  // the user's design objects. Used when the customer picks a color variation.
  // ==========================================================================

  function mockupImageOf(side) {
    const c = canvases[side];
    if (!c) {
      return null;
    }
    const objs = c.getObjects();
    for (let i = 0; i < objs.length; i++) {
      if (objs[i].pdMockup) {
        return objs[i];
      }
    }
    return null;
  }

  function removeMockup(side) {
    const c = canvases[side];
    if (!c) {
      return;
    }
    // Remove ALL mockup objects, not just the first — a previous swap/boot race
    // can leave a stale mockup that would otherwise cover the new one.
    c.getObjects()
      .filter((o) => o.pdMockup)
      .forEach((o) => c.remove(o));
  }

  /**
   * Swap the front/back mockup images (e.g. white shirt → black shirt) keeping
   * all user objects in place. Pass the URLs for the chosen variation.
   */
  function swapMockups(frontUrl, backUrl) {
    const urls = { front: frontUrl, back: backUrl };
    state.availableSides.forEach((side) => {
      removeMockup(side);
      const url = urls[side];
      if (url) {
        loadMockupForSide(side, url);
      } else if (canvases[side]) {
        canvases[side].renderAll();
      }
    });
  }

  // ==========================================================================
  // Side switching
  // ==========================================================================

  function setActiveSide(side) {
    if (SIDES.indexOf(side) === -1 || side === state.activeSide) {
      return;
    }
    if (state.availableSides.indexOf(side) === -1) {
      return;
    }
    const prev = state.activeSide;
    state.activeSide = side;
    applyMockupAspectToWrap(state.activeSide);

    if (canvases[prev]) {
      canvases[prev].discardActiveObject();
      canvases[prev].requestRenderAll();
    }
    state.hasSelection = false;
    state.selectionIsText = false;

    SIDES.forEach(applyContainerVisibility);

    if (canvases[state.activeSide]) {
      canvases[state.activeSide].requestRenderAll();
    }
    updateBoundsWarning();
    updateZoneCm();
    scheduleRefit();
  }

  function updateSideCount(side) {
    const c = canvases[side];
    if (!c) {
      return;
    }
    state.sideCounts[side] = c.getObjects().filter((o) => !o.excludeFromExport).length;
  }

  // ==========================================================================
  // Layout / refit
  // ==========================================================================

  let lastInnerW = 0;
  let lastInnerH = 0;
  let lastWrapW = 0;
  let lastWrapH = 0;
  let wrapObserver = null;
  let wrapObserverTimer = null;

  function fitCanvasToWrap(innerW, innerH) {
    const wrap = els.wrap;
    const c = activeCanvas();
    if (!wrap || !c) {
      return;
    }
    innerW = innerW || lastInnerW || c.getWidth();
    innerH = innerH || lastInnerH || c.getHeight();
    if (!innerW || !innerH) {
      return;
    }
    lastInnerW = innerW;
    lastInnerH = innerH;

    const rect = wrap.getBoundingClientRect();
    const style = window.getComputedStyle ? window.getComputedStyle(wrap) : null;
    const padX = style ? (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0) : 0;
    const padY = style ? (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0) : 0;
    const availW = Math.max(50, rect.width - padX);
    const availH = Math.max(50, rect.height - padY);
    const scale = Math.min(availW / innerW, availH / innerH, 1);
    const cssW = Math.floor(innerW * scale);
    const cssH = Math.floor(innerH * scale);

    c.setDimensions({ width: cssW, height: cssH }, { cssOnly: true });

    const px = (n) => n + 'px';
    if (c.lowerCanvasEl) {
      c.lowerCanvasEl.style.width = px(cssW);
      c.lowerCanvasEl.style.height = px(cssH);
    }
    if (c.upperCanvasEl) {
      c.upperCanvasEl.style.width = px(cssW);
      c.upperCanvasEl.style.height = px(cssH);
    }
    if (c.wrapperEl) {
      c.wrapperEl.style.width = px(cssW);
      c.wrapperEl.style.height = px(cssH);
      c.wrapperEl.style.position = 'absolute';
      c.wrapperEl.style.top = '50%';
      c.wrapperEl.style.left = '50%';
      c.wrapperEl.style.transform = 'translate(-50%, -50%)';
    }
  }

  function scheduleRefit() {
    if (!activeCanvas()) {
      return;
    }
    raf(() => {
      raf(() => {
        fitCanvasToWrap();
        setTimeout(fitCanvasToWrap, 0);
      });
    });
  }

  function aggressiveRefit() {
    if (!activeCanvas()) {
      return;
    }
    [0, 80, 200, 400].forEach((ms) => {
      setTimeout(() => {
        if (activeCanvas()) {
          fitCanvasToWrap();
        }
      }, ms);
    });
  }

  function observeWrap() {
    if (typeof window.ResizeObserver === 'undefined' || !els.wrap) {
      return;
    }
    if (wrapObserver) {
      try {
        wrapObserver.disconnect();
      } catch (e) {
        /* ignore */
      }
    }
    wrapObserver = new ResizeObserver(() => {
      if (!activeCanvas()) {
        return;
      }
      clearTimeout(wrapObserverTimer);
      wrapObserverTimer = setTimeout(() => {
        if (!els.wrap) {
          return;
        }
        const r = els.wrap.getBoundingClientRect();
        if (Math.abs(r.width - lastWrapW) < 1 && Math.abs(r.height - lastWrapH) < 1) {
          return;
        }
        lastWrapW = r.width;
        lastWrapH = r.height;
        fitCanvasToWrap();
      }, 80);
    });
    wrapObserver.observe(els.wrap);
  }

  // ==========================================================================
  // Touch gestures: pinch-zoom + 2-finger pan
  // ==========================================================================

  function attachTouchGestures(c) {
    if (!c || !c.upperCanvasEl) {
      return;
    }
    const el = c.upperCanvasEl;
    // Active pinch, or null. `mode` is decided at touchstart and never changes
    // mid-gesture: 'object' when something is selected, 'canvas' otherwise.
    let g = null;

    function dist(a, b) {
      const dx = b.clientX - a.clientX;
      const dy = b.clientY - a.clientY;
      return Math.sqrt(dx * dx + dy * dy);
    }
    function midpoint(a, b) {
      const r = el.getBoundingClientRect();
      return {
        x: (a.clientX + b.clientX) / 2 - r.left,
        y: (a.clientY + b.clientY) / 2 - r.top,
      };
    }

    el.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length !== 2) {
          return;
        }
        e.preventDefault();
        const startDist = dist(e.touches[0], e.touches[1]);
        if (!startDist) {
          return;
        }
        const obj = c.getActiveObject();
        if (obj && !obj.pdMockup) {
          // Pinch scales the selection — the mockup itself is never a target.
          g = {
            mode: 'object',
            obj,
            startDist,
            isText: isTextObject(obj),
            startFontSize: (obj.fontSize || 48) * (obj.scaleX || 1),
            startScaleX: obj.scaleX || 1,
            startScaleY: obj.scaleY || 1,
            center: obj.getCenterPoint(),
          };
          return;
        }
        g = {
          mode: 'canvas',
          startDist,
          startZoom: c.getZoom(),
          center: midpoint(e.touches[0], e.touches[1]),
        };
        c.discardActiveObject();
        c.requestRenderAll();
      },
      { passive: false }
    );
    el.addEventListener(
      'touchmove',
      (e) => {
        if (!g || e.touches.length !== 2) {
          return;
        }
        e.preventDefault();
        const ratio = dist(e.touches[0], e.touches[1]) / g.startDist;

        if (g.mode === 'object') {
          const o = g.obj;
          if (g.isText) {
            // Write fontSize directly instead of scaleX — nothing to bake later,
            // and the size readout tracks the fingers live.
            const size = clampFont(g.startFontSize * ratio);
            o.set({ fontSize: size, scaleX: 1, scaleY: 1 });
            state.text.fontSize = size;
          } else {
            const clamp = (n) => Math.max(OBJ_SCALE_MIN, Math.min(OBJ_SCALE_MAX, n));
            o.set({ scaleX: clamp(g.startScaleX * ratio), scaleY: clamp(g.startScaleY * ratio) });
          }
          o.setPositionByOrigin(g.center, 'center', 'center');
          o.setCoords();
          designChanged(c.pdSide);
          c.requestRenderAll();
          return;
        }

        const z = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, g.startZoom * ratio));
        c.zoomToPoint(new fabric.Point(g.center.x, g.center.y), z);
        state.zoomVisible = c.getZoom() > 1.05;
      },
      { passive: false }
    );
    function endGesture(e) {
      if (e.touches && e.touches.length >= 2) {
        return;
      }
      if (g && g.mode === 'object') {
        c.fire('object:modified', { target: g.obj });
      }
      g = null;
    }
    el.addEventListener('touchend', endGesture);
    el.addEventListener('touchcancel', endGesture);
  }

  function resetZoom() {
    const c = activeCanvas();
    if (!c) {
      return;
    }
    c.setZoom(1);
    c.absolutePan(new fabric.Point(0, 0));
    c.requestRenderAll();
    state.zoomVisible = false;
  }

  // ==========================================================================
  // Selection / text controls
  // ==========================================================================

  function onSelection() {
    const c = activeCanvas();
    if (!c) {
      return;
    }
    const obj = c.getActiveObject();
    state.hasSelection = !!obj;
    const isText = isTextObject(obj);
    state.selectionIsText = isText;
    if (isText) {
      syncTextControls(obj);
      if (isMobile()) {
        emit('selectText');
      }
    }
  }

  function syncTextControls(obj) {
    if (!isTextObject(obj)) {
      return;
    }
    state.text.value = obj.text || '';
    state.text.fill = normalizeColor(obj.fill) || '#111111';
    state.text.fontSize = Math.round(obj.fontSize || 48);
    state.text.fontFamily = obj.fontFamily || 'Arial';
    state.text.textAlign = obj.textAlign || 'left';
    state.text.bold = obj.fontWeight === 'bold' || obj.fontWeight >= 600;
    state.text.italic = obj.fontStyle === 'italic';
    state.text.underline = !!obj.underline;
  }

  /**
   * Fold a text object's scaleX/scaleY back into fontSize and reset scale to 1,
   * keeping the object visually anchored on its center. Fabric's corner scaling
   * is uniform (canvas.uniformScaling), so scaleX is the authoritative factor.
   */
  function bakeTextScale(obj) {
    if (!isTextObject(obj)) {
      return;
    }
    const sx = obj.scaleX || 1;
    if (Math.abs(sx - 1) > 0.001) {
      const center = obj.getCenterPoint();
      obj.set({ fontSize: clampFont((obj.fontSize || 48) * sx), scaleX: 1, scaleY: 1 });
      // Textbox keeps an explicit width that must follow the same factor;
      // IText/Text auto-size from the glyphs so they need nothing here.
      if (obj.type === 'textbox' && obj.width) {
        obj.set('width', obj.width * sx);
      }
      obj.setPositionByOrigin(center, 'center', 'center');
      obj.setCoords();
    }
    syncTextControls(obj);
    const c = activeCanvas();
    if (c) {
      c.requestRenderAll();
    }
  }

  function applyToActiveText(mutator) {
    const c = activeCanvas();
    if (!c) {
      return;
    }
    const obj = c.getActiveObject();
    if (!isTextObject(obj)) {
      return;
    }
    // A longer text or another font grows both ways, so a centered text stays centered.
    const center = obj.getCenterPoint();
    mutator(obj);
    obj.setPositionByOrigin(center, 'center', 'center');
    obj.setCoords();
    // A new size or text changes the footprint just like a drag does.
    designChanged(state.activeSide);
    c.requestRenderAll();
  }

  // The customer picked a text colour; until then texts contrast with the garment.
  let inkPicked = false;

  // Text setters used by TextControls (keep state.text in sync too).
  function setText(v) {
    state.text.value = v;
    applyToActiveText((o) => o.set('text', v));
  }
  function setFill(v) {
    state.text.fill = v;
    inkPicked = true;
    applyToActiveText((o) => {
      o.set('fill', v);
      o.pdAutoInk = false;
    });
  }
  // Lower bound stays at 1 (not FONT_MIN) so typing "1" on the way to "18" isn't
  // rewritten under the cursor; the upper bound is hard.
  function setFontSize(v) {
    const size = parseInt(v, 10);
    if (!size || size < 1) {
      return;
    }
    const next = Math.min(size, FONT_MAX);
    state.text.fontSize = next;
    applyToActiveText((o) => {
      const center = o.getCenterPoint();
      o.set({ fontSize: next, scaleX: 1, scaleY: 1 });
      o.setPositionByOrigin(center, 'center', 'center');
    });
  }

  /** A− / A+ : dir is -1 or +1. Works off the live object, not the mirror. */
  function nudgeFontSize(dir) {
    const c = activeCanvas();
    const obj = c ? c.getActiveObject() : null;
    const current = isTextObject(obj)
      ? (obj.fontSize || 48) * (obj.scaleX || 1)
      : parseInt(state.text.fontSize, 10) || 48;
    setFontSize(clampFont(current + fontStep(current) * (dir < 0 ? -1 : 1)));
  }
  function setFontFamily(v) {
    state.text.fontFamily = v;
    applyToActiveText((o) => o.set('fontFamily', v));
  }
  function setTextAlign(v) {
    state.text.textAlign = v;
    applyToActiveText((o) => o.set('textAlign', v));
  }
  function toggleBold() {
    applyToActiveText((o) => {
      const makeBold = o.fontWeight !== 'bold';
      o.set('fontWeight', makeBold ? 'bold' : 'normal');
      state.text.bold = makeBold;
    });
  }
  function toggleItalic() {
    applyToActiveText((o) => {
      const makeItalic = o.fontStyle !== 'italic';
      o.set('fontStyle', makeItalic ? 'italic' : 'normal');
      state.text.italic = makeItalic;
    });
  }
  function toggleUnderline() {
    applyToActiveText((o) => {
      const makeU = !o.underline;
      o.set('underline', makeU);
      state.text.underline = makeU;
    });
  }

  // ==========================================================================
  // Printable area: one dashed zone over the mockup, at real scale. The config
  // gives it as fractions (0..1) of the mockup, measured on garment size M, and
  // its width in cm. Every user object gets a clipPath, so nothing outside the
  // zone is printed.
  //
  // The zone is as big as the largest print (28 × 40 cm). On a 3XL it covers
  // less of the shirt than on an XS, because the print keeps its cm while the
  // garment grows. The print size the customer pays for (Mic / Mediu / Mare) is
  // the smallest one the design fits in.
  // ==========================================================================

  function printAreaFractionFor(side) {
    const pa = config && config.product && config.product.print_area;
    if (!pa || typeof pa !== 'object') {
      return null;
    }
    const f = pa[side];
    if (!f) {
      return null;
    }
    const x = Number(f.x);
    const y = Number(f.y);
    const w = Number(f.w);
    const h = Number(f.h);
    if (!isFinite(x) || !isFinite(y) || !(w > 0) || !(h > 0)) {
      return null;
    }
    const cx = Math.max(0, Math.min(1, x));
    const cy = Math.max(0, Math.min(1, y));
    return { x: cx, y: cy, w: Math.min(1 - cx, w), h: Math.min(1 - cy, h) };
  }

  // The configured zone (garment size M) in canvas pixels.
  function zonePixelRect(side) {
    const f = printAreaFractionFor(side);
    const c = canvases[side];
    if (!f || !c) {
      return null;
    }
    const W = c.getWidth();
    const H = c.getHeight();
    return { left: f.x * W, top: f.y * H, width: f.w * W, height: f.h * H };
  }

  // Chosen garment size: `scale` = its chest width over size M's (1.3 for a 3XL).
  let garment = { size: '', scale: 1 };

  // Print size the next design on a side starts at, until it has one.
  const startSizes = { front: '', back: '' };

  function printSizesConfig() {
    const ps = config && config.product && config.product.print_sizes;
    return ps && ps.sizes && Number(ps.zone_width_cm) > 0 ? ps : null;
  }

  function resolvePrintSize(slug) {
    const ps = printSizesConfig();
    return ps && slug && ps.sizes[slug] ? { slug, ...ps.sizes[slug] } : null;
  }

  function largestPrint() {
    const all = Object.values(printSizesConfig().sizes);
    return {
      w: Math.max(...all.map((s) => Number(s.w))),
      h: Math.max(...all.map((s) => Number(s.h))),
    };
  }

  function pxPerCm(side) {
    const zone = zonePixelRect(side);
    const ps = printSizesConfig();
    return zone && ps ? zone.width / Number(ps.zone_width_cm) / garment.scale : 0;
  }

  // The printable rectangle for the chosen garment size, in canvas pixels.
  function printAreaPixelRect(side) {
    const zone = zonePixelRect(side);
    if (!zone || !printSizesConfig()) {
      return zone;
    }
    const k = pxPerCm(side);
    const kM = k * garment.scale;
    const max = largestPrint();
    // A configured zone smaller than the largest print ends at something on the
    // garment (the hoodie pocket), so it never grows past its edge.
    const fit = (zonePx, cm) => (zonePx < (cm - 0.5) * kM ? Math.min(zonePx, cm * k) : cm * k);
    const width = fit(zone.width, max.w);
    const height = fit(zone.height, max.h);
    return { left: zone.left + (zone.width - width) / 2, top: zone.top, width, height };
  }

  // Bounding box of the given objects in canvas pixels, or null when empty.
  function designBounds(objs) {
    let box = null;
    // Objects in a multi-selection have coordinates relative to it.
    new Set(objs.map((o) => o.group || o)).forEach((o) => {
      o.setCoords();
      const br = o.getBoundingRect(true, true);
      box = {
        l: Math.min(box ? box.l : Infinity, br.left),
        t: Math.min(box ? box.t : Infinity, br.top),
        r: Math.max(box ? box.r : -Infinity, br.left + br.width),
        b: Math.max(box ? box.b : -Infinity, br.top + br.height),
      };
    });
    return box;
  }

  function userObjects(side) {
    const c = canvases[side];
    return c ? c.getObjects().filter(isUserObject) : [];
  }

  // What actually gets printed: the design's box, cut at the zone's edges.
  function printedRect(side) {
    const box = designBounds(userObjects(side));
    const px = printAreaPixelRect(side);
    if (!box || !px) {
      return null;
    }
    const left = Math.max(box.l, px.left);
    const top = Math.max(box.t, px.top);
    const width = Math.min(box.r, px.left + px.width) - left;
    const height = Math.min(box.b, px.top + px.height) - top;
    return width > 0 && height > 0 ? { left, top, width, height } : null;
  }

  const roundCm = (n) => Math.round(n * 10) / 10;

  /**
   * The smallest print size a design of w × h cm fits in, upright or turned on
   * its side. Mirrors Design_Storage::print_size_for() — keep them in step.
   */
  function printSizeFor(w, h) {
    const keys = Object.keys(printSizesConfig().sizes);
    const fits = (s) => (w <= s.w && h <= s.h) || (w <= s.h && h <= s.w);
    return keys.find((k) => fits(printSizesConfig().sizes[k])) || keys[keys.length - 1];
  }

  // How much to scale a design (px box) so it fills a print size within the zone.
  function scaleToSize(side, size, box) {
    const px = printAreaPixelRect(side);
    const k = pxPerCm(side);
    const w = box.r - box.l;
    const h = box.b - box.t;
    const fill = (cmW, cmH) => Math.min(Math.min(px.width, cmW * k) / w, Math.min(px.height, cmH * k) / h);
    return Math.max(fill(size.w, size.h), fill(size.h, size.w));
  }

  // Refresh what the UI shows about a side: the design in cm, its print size and
  // which of the sizes it can be scaled to.
  function updateDesign(side) {
    const ps = printSizesConfig();
    if (!ps || !canvases[side]) {
      return;
    }
    const k = pxPerCm(side);
    const rect = printedRect(side);
    const box = designBounds(userObjects(side));
    const cm = rect && k ? { w: roundCm(rect.width / k), h: roundCm(rect.height / k) } : null;
    state.designCm[side] = cm;
    state.printSizes[side] = resolvePrintSize(cm ? printSizeFor(cm.w, cm.h) : startSizes[side]);
    const reachable = {};
    Object.keys(ps.sizes).forEach((slug) => {
      if (!box) {
        reachable[slug] = true;
        return;
      }
      const s = scaleToSize(side, ps.sizes[slug], box) / k;
      reachable[slug] = printSizeFor(roundCm((box.r - box.l) * s), roundCm((box.b - box.t) * s)) === slug;
    });
    state.reachable[side] = reachable;
  }

  function updateZoneCm() {
    const side = state.activeSide;
    const px = printAreaPixelRect(side);
    const k = pxPerCm(side);
    state.zoneCm = px && k ? { w: roundCm(px.width / k), h: roundCm(px.height / k) } : null;
  }

  /** Scale a side's design by `k`, moving its box's top-left corner to (left, top). */
  function transformDesign(side, box, k, left, top) {
    userObjects(side).forEach((o) => {
      const center = o.getCenterPoint();
      const scale = (o.scaleX || 1) * k;
      if (isTextObject(o)) {
        // Not rounded: a rounded font size would move the design by a few mm.
        const size = Math.max(1, Math.min(FONT_MAX, (o.fontSize || 48) * scale));
        o.set({ fontSize: size, scaleX: 1, scaleY: 1 });
        if (o.type === 'textbox' && o.width) {
          o.set('width', o.width * scale);
        }
      } else {
        o.set({ scaleX: scale, scaleY: (o.scaleY || 1) * k });
      }
      o.setPositionByOrigin(new fabric.Point(left + (center.x - box.l) * k, top + (center.y - box.t) * k), 'center', 'center');
      o.setCoords();
    });
  }

  // Scale the design and keep it centered where it was, inside the zone.
  function scaleDesign(side, k) {
    const c = canvases[side];
    const px = printAreaPixelRect(side);
    const active = c.getActiveObject();
    if (active && active.type === 'activeSelection') {
      c.discardActiveObject();
    }
    const box = designBounds(userObjects(side));
    if (!box || !px) {
      return;
    }
    const w = (box.r - box.l) * k;
    const h = (box.b - box.t) * k;
    const inside = (n, from, room) => from + Math.max(0, Math.min(room, n - from));
    transformDesign(
      side,
      box,
      k,
      inside((box.l + box.r - w) / 2, px.left, px.width - w),
      inside((box.t + box.b - h) / 2, px.top, px.height - h)
    );
    syncTextControls(c.getActiveObject());
    updateDesign(side);
    updateBoundsWarning();
    c.requestRenderAll();
  }

  /**
   * Mic / Mediu / Mare: scale the side's design to that print size. Without a
   * design, the next one starts at it.
   */
  function setPrintSize(side, slug) {
    const size = resolvePrintSize(slug);
    if (!size || !canvases[side]) {
      return;
    }
    startSizes[side] = slug;
    const box = designBounds(userObjects(side));
    if (box) {
      scaleDesign(side, scaleToSize(side, size, box));
    } else {
      updateDesign(side);
    }
  }

  /**
   * The customer chose another garment size. The design keeps its cm, so on the
   * mockup it gets smaller or bigger, around the top center of the zone.
   */
  function setGarment(next) {
    const to = { size: (next && next.size) || '', scale: Number(next && next.scale) || 1 };
    state.garmentSize = to.size;
    if (to.scale === garment.scale) {
      garment = to;
      return;
    }
    const k = garment.scale / to.scale;
    const before = { front: printAreaPixelRect('front'), back: printAreaPixelRect('back') };
    garment = to;
    SIDES.forEach((side) => {
      const c = canvases[side];
      const from = before[side];
      if (!c) {
        return;
      }
      if (from && printSizesConfig() && userObjects(side).length) {
        c.discardActiveObject();
        const box = designBounds(userObjects(side));
        const px = printAreaPixelRect(side);
        const cx = from.left + from.width / 2;
        transformDesign(side, box, k, cx + (box.l - cx) * k, px.top + (box.t - from.top) * k);
        const after = designBounds(userObjects(side));
        // Only a design taller than the room above the pocket has to shrink.
        scaleDesign(side, Math.min(1, px.width / (after.r - after.l), px.height / (after.b - after.t)));
      }
      refreshPrintArea(side);
    });
  }

  // The sizes a fresh editor starts at: the product's per-side defaults.
  function defaultPrintSizes() {
    const ps = printSizesConfig();
    const d = (ps && ps.default) || {};
    const first = ps ? Object.keys(ps.sizes)[0] || '' : '';
    return {
      front: ps && ps.sizes[d.front] ? d.front : first,
      back: ps && ps.sizes[d.back] ? d.back : first,
    };
  }

  // ---- dragging near the middle of the zone snaps to it, with a guide line.
  let centerGuide = null;

  function snapToCenter(c, obj) {
    const px = printAreaPixelRect(c.pdSide);
    centerGuide = null;
    if (!px || !obj) {
      return;
    }
    const x = px.left + px.width / 2;
    const p = obj.getCenterPoint();
    if (Math.abs(p.x - x) < px.width * 0.025) {
      obj.setPositionByOrigin(new fabric.Point(x, p.y), 'center', 'center');
      centerGuide = { c, x, top: px.top, bottom: px.top + px.height };
    }
  }

  function drawCenterGuide(c) {
    if (!centerGuide || centerGuide.c !== c) {
      return;
    }
    const ctx = c.contextContainer;
    const v = c.viewportTransform;
    ctx.save();
    ctx.transform(v[0], v[1], v[2], v[3], v[4], v[5]);
    ctx.strokeStyle = guideColor(c.pdSide);
    ctx.lineWidth = Math.max(1, c.getWidth() / 800);
    ctx.beginPath();
    ctx.moveTo(centerGuide.x, centerGuide.top);
    ctx.lineTo(centerGuide.x, centerGuide.bottom);
    ctx.stroke();
    ctx.restore();
  }

  function clearCenterGuide(c) {
    if (centerGuide) {
      centerGuide = null;
      c.requestRenderAll();
    }
  }

  // ---- is the garment dark under the print? Decides the guide's colour and the
  // colour a new text starts with.
  const darkMockup = { front: false, back: false };

  function detectDarkMockup(side, img) {
    const f = printAreaFractionFor(side) || { x: 0.4, y: 0.4, w: 0.2, h: 0.2 };
    try {
      const probe = document.createElement('canvas');
      probe.width = probe.height = 8;
      const ctx = probe.getContext('2d');
      const { naturalWidth: w, naturalHeight: h } = img;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, 8, 8);
      ctx.drawImage(img, f.x * w, f.y * h, f.w * w, f.h * h, 0, 0, 8, 8);
      const d = ctx.getImageData(0, 0, 8, 8).data;
      let sum = 0;
      for (let i = 0; i < d.length; i += 4) {
        sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      }
      darkMockup[side] = sum / 64 < 128;
    } catch (e) {
      darkMockup[side] = false; // cross-origin mockup
    }
    // Texts still in the automatic colour follow the garment.
    userObjects(side).forEach((o) => {
      if (o.pdAutoInk) {
        o.set('fill', autoInk(side));
      }
    });
    if (canvases[side]) {
      syncTextControls(canvases[side].getActiveObject());
    }
  }

  function autoInk(side) {
    return darkMockup[side] ? '#ffffff' : '#111111';
  }
  function guideColor(side) {
    return darkMockup[side] ? '#8ab8ff' : '#1a73e8';
  }

  function boundaryOf(side) {
    const c = canvases[side];
    if (!c) {
      return null;
    }
    return c.getObjects().find((o) => o.pdPrintArea) || null;
  }

  function isUserObject(o) {
    return !!o && !o.pdMockup && !o.pdPrintArea && !o.excludeFromExport;
  }

  function makeClipRect(side) {
    const px = printAreaPixelRect(side);
    if (!px) {
      return null;
    }
    const clip = new fabric.Rect({
      left: px.left,
      top: px.top,
      width: px.width,
      height: px.height,
      absolutePositioned: true,
    });
    clip.pdClip = true;
    return clip;
  }

  // Give every user object a clipPath matching the zone (or drop it when the
  // product has no zone). Updates geometry in place on a mockup swap so existing
  // objects re-clip to the new canvas dimensions.
  function clipUserObjectsForSide(side) {
    const px = printAreaPixelRect(side);
    userObjects(side).forEach((o) => {
      if (!px) {
        if (o.clipPath && o.clipPath.pdClip) {
          o.clipPath = null;
        }
        return;
      }
      if (o.clipPath && o.clipPath.pdClip) {
        o.clipPath.set({ left: px.left, top: px.top, width: px.width, height: px.height });
        o.dirty = true;
      } else {
        o.clipPath = makeClipRect(side);
      }
    });
  }

  // (Re)build the dashed boundary rect for a side from the current canvas dims,
  // and refresh clipping. Called after every dimension change (mockup load/swap).
  function refreshPrintArea(side) {
    const c = canvases[side];
    if (!c) {
      return;
    }
    c.getObjects().filter((o) => o.pdPrintArea).forEach((o) => c.remove(o));
    const px = printAreaPixelRect(side);
    if (px) {
      const line = Math.max(1, Math.round(c.getWidth() * 0.0022));
      const rect = new fabric.Rect({
        left: px.left - line / 2,
        top: px.top - line / 2,
        width: px.width,
        height: px.height,
        fill: 'rgba(0,0,0,0)',
        stroke: guideColor(side),
        strokeDashArray: [line * 4, line * 3],
        strokeWidth: line,
        strokeUniform: true,
        selectable: false,
        evented: false,
        hoverCursor: 'default',
        excludeFromExport: true,
        objectCaching: false,
      });
      rect.pdPrintArea = true;
      c.add(rect);
      c.bringToFront(rect);
    }
    clipUserObjectsForSide(side);
    c.requestRenderAll();
    updateDesign(side);
    if (side === state.activeSide) {
      updateBoundsWarning();
      updateZoneCm();
    }
  }

  // Does the object stick out of the printable rectangle (in absolute canvas
  // coords)? Used to warn the customer that part of the design won't be printed.
  function objectExceedsZone(o, px) {
    const box = designBounds([o]);
    const eps = 0.5;
    return (
      box.l < px.left - eps ||
      box.t < px.top - eps ||
      box.r > px.left + px.width + eps ||
      box.b > px.top + px.height + eps
    );
  }

  const OOB_COLOR = '#e53935';

  // Re-evaluate every user object on the active side: highlight the ones that
  // spill outside the zone in red and toggle the reactive warning flag.
  function updateBoundsWarning() {
    const side = state.activeSide;
    const c = canvases[side];
    const px = printAreaPixelRect(side);
    if (!c || !px) {
      state.outOfBounds = false;
      return;
    }
    let any = false;
    let changed = false;
    userObjects(side).forEach((o) => {
      const out = objectExceedsZone(o, px);
      const color = out ? OOB_COLOR : guideColor(side);
      if (o.borderColor !== color) {
        o.set({ borderColor: color, cornerColor: color, cornerStrokeColor: color });
        changed = true;
      }
      if (out) {
        any = true;
      }
    });
    state.outOfBounds = any;
    if (changed) {
      c.requestRenderAll();
    }
  }

  // The design changed size or place: refresh its cm, its print size and the warning.
  function designChanged(side) {
    updateDesign(side);
    updateBoundsWarning();
  }

  // Where a new object goes (canvas pixels): the starting print size, in the
  // zone — or the same 60% of the canvas as always when there is no zone.
  function spawnBox(side) {
    const px = printAreaPixelRect(side);
    const size = resolvePrintSize(startSizes[side]);
    if (px && size) {
      const k = pxPerCm(side);
      const width = Math.min(px.width, size.w * k);
      const height = Math.min(px.height, size.h * k);
      const box = designBounds(userObjects(side));
      // Next to a bigger design, a 10 cm object would look lost.
      const grow = box ? Math.max(1, ((box.r - box.l) * 0.7) / width) : 1;
      return { width: Math.min(px.width, width * grow), height: Math.min(px.height, height * grow), zone: px, size, k };
    }
    const c = canvases[side];
    const zone = px || {
      left: c.getWidth() * 0.2,
      top: c.getHeight() * 0.2,
      width: c.getWidth() * 0.6,
      height: c.getHeight() * 0.6,
    };
    return { width: zone.width * 0.8, height: zone.height * 0.8, zone, size: null, k: 0 };
  }

  // Put a new object (already sized) in the zone: under the design that is
  // already there if it fits, else where the print size starts.
  function placeNewObject(side, obj, spawn) {
    const { zone, size, k } = spawn;
    const w = obj.getScaledWidth();
    const h = obj.getScaledHeight();
    const box = designBounds(userObjects(side));
    const gap = zone.width * 0.02;
    let left = zone.left + (zone.width - w) / 2;
    let top;
    if (box && box.b + gap + h <= zone.top + zone.height) {
      left = Math.max(zone.left, Math.min(zone.left + zone.width - w, (box.l + box.r - w) / 2));
      top = box.b + gap;
    } else if (size && size.anchor === 'center') {
      top = zone.top + (zone.height - h) / 2;
    } else {
      // A few cm under the collar; a print as tall as the zone starts at its top.
      top = zone.top + Math.min((zone.height - h) / 2, 4 * k);
      if (size && size.anchor === 'chest' && side === 'front') {
        // Wearer's left chest is on the viewer's right.
        left = zone.left + zone.width - w;
      }
    }
    obj.set({ left, top, originX: 'left', originY: 'top' });
    obj.setCoords();
  }

  // ==========================================================================
  // Tools
  // ==========================================================================

  function addText() {
    const c = activeCanvas();
    if (!c) {
      console.warn('[PD] addText: canvas not ready yet.');
      return;
    }
    try {
      const side = state.activeSide;
      const spawn = spawnBox(side);
      const fontSize = parseInt(state.text.fontSize, 10) || 48;
      const t = new fabric.IText(config.i18n.placeholder || 'Textul tău aici', {
        fontSize: fontSize,
        fill: inkPicked ? state.text.fill : autoInk(side),
        fontFamily: state.text.fontFamily || 'Arial',
        textAlign: state.text.textAlign || 'left',
        fontWeight: state.text.bold ? 'bold' : 'normal',
        fontStyle: state.text.italic ? 'italic' : 'normal',
        underline: state.text.underline,
        originX: 'left',
        originY: 'top',
        editable: !isMobile(),
      });
      // Only corner handles: middle handles scale non-uniformly, which fontSize
      // (a single scalar) cannot represent once we bake the scale in.
      t.setControlsVisibility({ mt: false, mb: false, ml: false, mr: false });
      t.pdAutoInk = !inkPicked;
      // The first text fills the print size the design starts at (10 cm wide on
      // the front); the next ones keep the size of the last, if they fit.
      const fit = Math.max(FONT_MIN, Math.floor((fontSize * spawn.width * 0.9) / t.width));
      if (fit < fontSize || (spawn.size && !userObjects(side).length)) {
        t.set('fontSize', fit);
      }
      placeNewObject(side, t, spawn);
      c.add(t);
      c.setActiveObject(t);
      c.requestRenderAll();
      if (isMobile()) {
        // Fresh text is empty of intent — go straight to the full sheet so the
        // user can type. Tapping an existing text only shows the quick bar.
        emit('requestTextSheet');
        setTimeout(() => emit('focusTextValue'), 50);
      }
    } catch (err) {
      console.error('[PD] addText a eșuat:', err);
      say('Eroare la adăugarea textului. Verifică consola.');
    }
  }

  function deleteSelected() {
    const c = activeCanvas();
    if (!c) {
      return;
    }
    const obj = c.getActiveObject();
    if (!obj || obj.pdMockup) {
      return;
    }
    if (obj.type === 'activeSelection') {
      obj.forEachObject((o) => {
        if (!o.pdMockup) {
          c.remove(o);
        }
      });
      c.discardActiveObject();
    } else {
      c.remove(obj);
    }
    c.requestRenderAll();
  }

  // Fires selection:cleared, so the selection mirror and sheets follow.
  function clearSelection() {
    const c = activeCanvas();
    if (!c || !c.getActiveObject()) {
      return;
    }
    c.discardActiveObject();
    c.requestRenderAll();
  }

  function addUploadedImage(url) {
    const c = activeCanvas();
    if (!c) {
      return;
    }
    const native = new Image();
    if (!sameOrigin(url)) {
      native.crossOrigin = 'anonymous';
    }
    native.onload = function () {
      try {
        const side = c.pdSide;
        const spawn = spawnBox(side);
        const scale = Math.min(spawn.width / native.naturalWidth, spawn.height / native.naturalHeight);
        const fImg = new fabric.Image(native, { scaleX: scale, scaleY: scale });
        placeNewObject(side, fImg, spawn);
        c.add(fImg);
        c.setActiveObject(fImg);
        c.requestRenderAll();
        say('');
      } catch (err) {
        console.error('[PD] addUploadedImage a eșuat:', err);
        say('Eroare la adăugarea imaginii. Verifică consola.');
      }
    };
    native.onerror = function () {
      console.error('[PD] Imaginea uploadată nu s-a putut încărca pe canvas:', url);
      say('Imaginea nu s-a putut afișa.');
    };
    native.src = url;
  }

  // ==========================================================================
  // Serialize (both sides)
  // ==========================================================================

  // Where each designed side is printed (fractions of the mockup), how big in cm
  // and its print size, stored with the design so production knows where and how
  // big to print, and so the server can price it.
  function printDetails(design) {
    if (!printSizesConfig()) {
      return null;
    }
    const frames = {};
    SIDES.forEach((side) => {
      const c = canvases[side];
      const px = printedRect(side);
      const cm = state.designCm[side];
      if (!design[side] || !c || !px || !cm) {
        return;
      }
      const W = c.getWidth();
      const H = c.getHeight();
      frames[side] = {
        x: px.left / W,
        y: px.top / H,
        w: px.width / W,
        h: px.height / H,
        w_cm: cm.w,
        h_cm: cm.h,
        size: state.printSizes[side].slug,
      };
    });
    return { frames };
  }

  function serialize() {
    const design = { version: 2, front: null, back: null };
    const preview = { front: '', back: '' };
    let totalObjects = 0;

    // Hide the printable-area guides so the dashed border never bleeds into the
    // exported preview PNGs; restore them afterwards.
    const hiddenGuides = [];
    SIDES.forEach((side) => {
      const b = boundaryOf(side);
      if (b && b.visible !== false) {
        b.visible = false;
        hiddenGuides.push(b);
      }
    });

    try {
      SIDES.forEach((side) => {
        const c = canvases[side];
        if (!c) {
          return;
        }
        const sideJson = c.toJSON(['selectable', 'evented']);
        const userObjects = (sideJson.objects || []).filter((o) => !o.excludeFromExport);
        if (userObjects.length === 0) {
          return;
        }
        sideJson.objects = userObjects;
        let dataUri;
        try {
          dataUri = c.toDataURL({ format: 'png', multiplier: 1 });
        } catch (err) {
          console.error('[PD] toDataURL ' + side + ' a eșuat (canvas tainted?):', err);
          say('Eroare generare preview ' + side + '. Verifică consola.');
          throw err;
        }
        design[side] = sideJson;
        preview[side] = dataUri;
        totalObjects += userObjects.length;
      });
    } finally {
      hiddenGuides.forEach((b) => {
        b.visible = true;
      });
      if (hiddenGuides.length) {
        SIDES.forEach((side) => {
          const c = canvases[side];
          if (c) {
            c.requestRenderAll();
          }
        });
      }
    }

    return { design, preview, totalObjects, print: printDetails(design) };
  }

  // ==========================================================================
  // Boot / lifecycle
  // ==========================================================================

  function determineAvailableSides(data) {
    const sides = [];
    if (data && data.product) {
      if (data.product.mockup_front_url) {
        sides.push('front');
      }
      if (data.product.mockup_back_url) {
        sides.push('back');
      }
    }
    if (sides.length === 0) {
      if (data && data.product && data.product.mockup_url) {
        data.product.mockup_front_url = data.product.mockup_url;
      }
      sides.push('front');
    }
    return sides;
  }

  function disposeAllCanvases() {
    SIDES.forEach((s) => {
      if (canvases[s]) {
        try {
          canvases[s].dispose();
        } catch (e) {
          /* ignore */
        }
        canvases[s] = null;
      }
    });
  }

  function setElements(next) {
    els.wrap = next.wrap || els.wrap;
    els.front = next.front || els.front;
    els.back = next.back || els.back;
  }

  /**
   * (Re)boot the editor with a fresh PDData-shaped config. Elements must be set
   * first (CanvasStage does this on mount). Initializes canvases immediately —
   * CanvasStage only calls boot() when its DOM is present and visible.
   */
  function boot(nextConfig) {
    if (!nextConfig) {
      return;
    }
    config = nextConfig;

    disposeAllCanvases();

    state.hasSelection = false;
    state.selectionIsText = false;
    state.sideCounts = { front: 0, back: 0 };
    state.outOfBounds = false;
    state.zoomVisible = false;
    state.status = '';
    state.isMobile = isMobile();

    Object.assign(startSizes, defaultPrintSizes());
    SIDES.forEach((side) => {
      state.designCm[side] = null;
      state.reachable[side] = {};
      state.printSizes[side] = resolvePrintSize(startSizes[side]);
    });
    state.zoneCm = null;
    centerGuide = null;
    inkPicked = false;

    lastInnerW = 0;
    lastInnerH = 0;
    lastWrapW = 0;
    lastWrapH = 0;

    state.availableSides = determineAvailableSides(config);
    state.activeSide = state.availableSides.indexOf('front') !== -1 ? 'front' : state.availableSides[0];

    state.availableSides.forEach((s) => initCanvasForSide(s));
    aggressiveRefit();
    scheduleRefit();
    observeWrap();
  }

  function dispose() {
    if (wrapObserver) {
      try {
        wrapObserver.disconnect();
      } catch (e) {
        /* ignore */
      }
      wrapObserver = null;
    }
    disposeAllCanvases();
  }

  // Sync inline-edit availability + refit across the mobile/desktop threshold.
  function handleViewportResize() {
    state.isMobile = isMobile();
    if (!activeCanvas()) {
      return;
    }
    fitCanvasToWrap();
    state.zoomVisible = activeCanvas().getZoom() > 1.05;
    const mobile = isMobile();
    SIDES.forEach((s) => {
      const cv = canvases[s];
      if (!cv) {
        return;
      }
      cv.getObjects().forEach((o) => {
        if (isTextObject(o)) {
          o.editable = !mobile;
        }
      });
    });
  }

  return {
    state,
    on,
    say,
    setElements,
    boot,
    dispose,
    setActiveSide,
    swapMockups,
    setPrintSize,
    setGarment,
    addText,
    addUploadedImage,
    deleteSelected,
    clearSelection,
    setText,
    setFill,
    setFontSize,
    nudgeFontSize,
    setFontFamily,
    setTextAlign,
    toggleBold,
    toggleItalic,
    toggleUnderline,
    serialize,
    scheduleRefit,
    fitCanvasToWrap,
    aggressiveRefit,
    resetZoom,
    handleViewportResize,
    isMobile,
  };
}
