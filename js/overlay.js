/* ==========================================================================
   Quiz — js/overlay.js
   템플릿(배경 이미지 + templates/<id>/manifest.json) 위에 라이브 텍스트를
   '굽지 않고' 겹쳐 띄우는 공용 오버레이 렌더러.
   /admin/ 미리보기와 /play/ 송출 화면이 이 렌더러를 함께 쓴다.
   ========================================================================== */
(function () {
  'use strict';
  const OV = {};
  const FALLBACK_FONT = { css: '"Pretendard", "Apple SD Gothic Neo", "Malgun Gothic", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans KR", sans-serif', weight: 700 };

  OV.layoutIdFor = function (template, slide) {
    const kind = (slide && slide.kind) || 'prompt';
    const layouts = (template && template.layouts) || {};
    if (kind === 'cover') return 'cover';
    if (kind === 'end') return 'end';
    if (kind === 'info') return layouts.info ? 'info' : (layouts.prompt ? 'prompt' : 'info');
    if (kind === 'rules') return layouts.rules ? 'rules' : (layouts.info ? 'info' : (layouts.prompt ? 'prompt' : 'rules'));
    const variants = (template && template.promptVariants) || ['prompt'];
    const ord = slide && typeof slide._ordinal === 'number' ? slide._ordinal : 0;
    for (let i = 0; i < variants.length; i++) {
      const v = variants[(ord + i) % variants.length];
      if (layouts[v]) return v;
    }
    return layouts.prompt ? 'prompt' : Object.keys(layouts)[0];
  };

  OV.fitStage = function (stage) {
    const r = stage.getBoundingClientRect();
    if (r.width > 0) stage.style.setProperty('--uw', (r.width / 100) + 'px');
    if (r.height > 0) stage.style.setProperty('--uh', (r.height / 100) + 'px');
    return r;
  };

  let ro = null;
  OV.observe = function (stage) {
    if (ro) { try { ro.disconnect(); } catch (_) {} }
    OV.fitStage(stage);
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => { OV.fitStage(stage); });
      ro.observe(stage);
    }
  };

  OV.buildTokens = function (template, ctx) {
    const d = ctx.data || {};
    const s = ctx.slide || {};
    const bodyLines = String(s.body || '').split('\n');
    const indexRaw = Number(ctx.index) || 0;
    const totalRaw = Number(ctx.total) || 0;
    const cat = String(s.category || '').trim();
    return {
      title: String(d.title || ''),
      subtitle: String(d.subtitle || ''),
      brand: String(d.brand || ''),
      quizTitle: String(d.title || ''),
      category: cat,
      categoryDot: cat ? cat + '  ·  ' : '',
      prompt: String(s.prompt || ''),
      answer: String(s.answer || ''),
      hint: String(s.hint || ''),
      source: String(s.source || ''),
      body: String(s.body || ''),
      bodyLine1: bodyLines[0] || '',
      bodyLine2: bodyLines[1] || '',
      bodyLine3: bodyLines[2] || '',
      index: indexRaw ? String(indexRaw).padStart(2, '0') : '',
      indexRaw: indexRaw ? String(indexRaw) : '',
      total: totalRaw ? String(totalRaw).padStart(2, '0') : '',
      totalRaw: totalRaw ? String(totalRaw) : '',
      endTitle: String(s.prompt || d.title || ''),
      page: ctx.page ? String(ctx.page).padStart(2, '0') : '',
    };
  };
  const buildTokens = OV.buildTokens;

  function fillTemplate(str, tokens) {
    return String(str || '').replace(/\{(\w+)\}/g, (m, k) => (k in tokens ? tokens[k] : ''));
  }
  OV.fillTemplate = fillTemplate;

  /* 필드 하나의 표시 여부와 최종 문자열을 계산 (미리보기·송출·인쇄·PPTX 공용) */
  OV.fieldValue = function (field, tokens, ctx) {
    const reveal = !!ctx.reveal;
    if (field.showOn === 'question' && reveal) return { show: false, value: '' };
    if (field.showOn === 'answer' && !reveal) return { show: false, value: '' };
    let value = '';
    if (field.source) {
      const raw = (ctx.slide && ctx.slide[field.source] !== undefined) ? ctx.slide[field.source] : (ctx.data ? ctx.data[field.source] : '');
      const baseVal = raw === undefined || raw === null ? '' : String(raw);
      if (!baseVal.trim()) return { show: false, value: '' };
      value = (field.prefix || '') + baseVal + (field.suffix || '');
    } else {
      value = fillTemplate(field.value, tokens);
      if (!field.keepIfEmpty && !value.trim()) return { show: false, value: '' };
    }
    if (field.uppercase) value = value.toUpperCase();
    return { show: true, value: value };
  };

  OV.render = function (stage, template, tplBaseUrl, ctx) {
    if (!stage || !template) return null;
    const layoutId = OV.layoutIdFor(template, ctx.slide || {});
    const layout = (template.layouts || {})[layoutId];
    if (!layout) { stage.innerHTML = '<div class="stage-empty">이 템플릿에 없는 슬라이드예요.</div>'; return null; }

    const preset = (ctx.fontPreset && ctx.fontPreset.css) ? ctx.fontPreset : (function () {
      try { return (window.Quiz && Quiz.fontPreset) ? Quiz.fontPreset(ctx.data && ctx.data.fontFamily) : FALLBACK_FONT; } catch (_) { return FALLBACK_FONT; }
    })();
    stage.style.setProperty('--quiz-font', preset.css || FALLBACK_FONT.css);
    stage.style.setProperty('--quiz-weight', preset.weight || 800);

    const bgFile = (template.backgrounds || {})[layout.bg];
    const base = tplBaseUrl ? tplBaseUrl.replace(/\/$/, '') + '/' : '';
    const bgUrl = bgFile ? base + template.id + '/' + bgFile : '';
    const tokens = buildTokens(template, ctx);
    const reveal = !!ctx.reveal;

    let html = '';
    if (bgUrl) html += '<div class="stage-bg" style="background-image:url(\'' + encodeURI(bgUrl) + '\')"></div>';
    html += '<div class="stage-inner"></div>';
    stage.innerHTML = html;
    const inner = stage.querySelector('.stage-inner');

    (layout.fields || []).forEach((field, idx) => {
      // 표시 조건과 값 계산 (question / answer 공개 상태 포함)
      const fv = OV.fieldValue(field, tokens, ctx);
      if (!fv.show) return;
      const value = fv.value;

      const box = field.box || { x: 0, y: 0, w: 10, h: 10 };
      const el = document.createElement('div');
      el.className = 'ov-field';
      el.dataset.ov = field.role || ((field.showOn || '') + ':' + (field.source || field.value || '')).slice(0, 40);
      const st = el.style;
      st.left = box.x + '%';
      st.top = box.y + '%';
      st.width = box.w + '%';
      st.height = box.h + '%';
      const align = field.align || 'center';
      const valign = field.valign || 'middle';
      st.justifyContent = align === 'left' ? 'flex-start' : (align === 'right' ? 'flex-end' : 'center');
      st.alignItems = valign === 'top' ? 'flex-start' : (valign === 'bottom' ? 'flex-end' : 'center');
      st.textAlign = align === 'left' ? 'left' : (align === 'right' ? 'right' : 'center');

      let size = Number(field.size) || 3;
      el.dataset.baseSize = String(size);
      st.fontSize = 'calc(var(--uw) * ' + size + ')';
      st.color = field.color || '#211E1B';
      st.fontWeight = String(field.weight || (preset.weight || 800));
      if (field.lineHeight) st.lineHeight = String(field.lineHeight);
      if (field.letterSpacing) st.letterSpacing = 'calc(var(--uw) * ' + Number(field.letterSpacing) + ')';
      if (field.opacity !== undefined) st.opacity = String(field.opacity);
      if (field.fontStyle) st.fontStyle = field.fontStyle;

      if (field.card) {
        const c = field.card;
        if (c.bg) st.background = c.bg;
        if (c.border) st.border = 'calc(var(--uw) * ' + (c.borderWidth || 0.4) + ') solid ' + c.border;
        if (c.radius !== undefined) st.borderRadius = 'calc(var(--uw) * ' + Number(c.radius) + ')';
        if (c.shadow) st.boxShadow = 'calc(var(--uw) * 0.42) calc(var(--uw) * 0.42) 0 ' + (c.border || '#211E1B');
        st.overflow = 'visible';
      } else {
        st.overflow = 'hidden';
      }

      const span = document.createElement('span');
      span.className = 'ov-text';
      span.textContent = value;
      if (field.stroke && Number(field.stroke) > 0) {
        span.style.webkitTextStroke = 'calc(var(--uw) * ' + Number(field.stroke) + ') ' + (field.strokeColor || '#000000');
        span.style.paintOrder = 'stroke fill';
        if (field.shadow && Number(field.shadow) > 0) {
          const sh = 'calc(var(--uw) * ' + Number(field.shadow) + ')';
          span.style.textShadow = sh + ' ' + sh + ' 0 ' + (field.strokeColor || '#000000');
        }
      } else if (field.shadow && Number(field.shadow) > 0) {
        const sh = 'calc(var(--uw) * ' + Number(field.shadow) + ')';
        span.style.textShadow = sh + ' ' + sh + ' 0 rgba(0,0,0,.35)';
      }
      el.appendChild(span);
      inner.appendChild(el);

      // 자동 축소 (박스 밖으로 넘칠 때만)
      if (field.fit === 'shrink') {
        const minSize = size * 0.32;
        let guard = 0;
        while (guard < 40 && (span.scrollWidth > el.clientWidth + 1 || span.scrollHeight > el.clientHeight + 1) && size > minSize) {
          size *= 0.93;
          st.fontSize = 'calc(var(--uw) * ' + size + ')';
          guard++;
        }
        el.dataset.fittedSize = String(Math.round(size * 100) / 100);
      }
    });

    OV.fitStage(stage);
    return layoutId;
  };

  window.QuizOverlay = OV;
})();
