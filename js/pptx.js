/* ==========================================================================
   Quiz — js/pptx.js
   관리자 전용 PPTX 내보내기 (브라우저에서 바로 생성, 외부 라이브러리 없음)
   각 슬라이드 = 템플릿 배경 이미지(전체) + manifest 좌표의 텍스트 상자/카드.
   가벼운 '간단 내보내기'이며, PPTX 안의 폰트는 글꼴 이름으로만 지정된다.
   ========================================================================== */
(function () {
  'use strict';
  const PP = {};
  const SLIDE_W = 12192000; // 13.333 in (16:9)
  const SLIDE_H = 6858000;  // 7.5 in
  const SLIDE_W_PT = 960;

  const FACE_MAP = {
    'galmuri-bold': 'Galmuri11', 'galmuri': 'Galmuri11', 'dunggeunmo': 'DungGeunMo',
    '210-8bit': '210 8비트 Bold', '210-ultra': '210 네모진 Ultra-Bold', '210-bold': '210 네모진 Bold',
    'arcade': 'Arcade Gamer', 'black-han': 'Black Han Sans', 'jua': 'Jua', 'noto': 'Noto Sans KR', 'pretendard': 'Pretendard',
  };

  function xmlEsc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  }
  function hex6(c, fallback) {
    const m = /^#?([0-9a-fA-F]{6})/.exec(String(c || ''));
    return m ? m[1].toUpperCase() : (fallback || '000000');
  }

  /* ── CRC32 + ZIP(store) ──────────────────────────────────────────────── */
  let CRC_TABLE = null;
  function crc32(u8) {
    if (!CRC_TABLE) {
      CRC_TABLE = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        CRC_TABLE[n] = c >>> 0;
      }
    }
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < u8.length; i++) crc = CRC_TABLE[(crc ^ u8[i]) & 0xFF] ^ (crc >>> 8);
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }
  const enc = (s) => new TextEncoder().encode(s);

  function zipStore(files) {
    const parts = [];
    const central = [];
    let offset = 0;
    const now = new Date();
    const dosTime = ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) | ((now.getSeconds() >> 1) & 31);
    const dosDate = (((now.getFullYear() - 1980) & 127) << 9) | (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);
    for (const f of files) {
      const nameBytes = enc(f.name);
      const data = (typeof f.data === 'string') ? enc(f.data) : f.data;
      const crc = crc32(data);
      const lh = new Uint8Array(30 + nameBytes.length);
      const dv = new DataView(lh.buffer);
      dv.setUint32(0, 0x04034b50, true);
      dv.setUint16(4, 20, true);
      dv.setUint16(6, 0x0800, true); // UTF-8 names
      dv.setUint16(8, 0, true);      // store
      dv.setUint16(10, dosTime, true);
      dv.setUint16(12, dosDate, true);
      dv.setUint32(14, crc, true);
      dv.setUint32(18, data.length, true);
      dv.setUint32(22, data.length, true);
      dv.setUint16(26, nameBytes.length, true);
      dv.setUint16(28, 0, true);
      lh.set(nameBytes, 30);
      parts.push(lh, data);
      const ch = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(ch.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, dosTime, true);
      cv.setUint16(14, dosDate, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      ch.set(nameBytes, 46);
      central.push(ch);
      offset += lh.length + data.length;
    }
    let centralSize = 0;
    for (const ch of central) centralSize += ch.length;
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);
    return new Blob([...parts, ...central, eocd], { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' });
  }

  /* ── XML 조각 ────────────────────────────────────────────────────────── */
  const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';

  function contentTypes(slideCount) {
    const slides = [];
    for (let i = 1; i <= slideCount; i++) slides.push('<Override PartName="/ppt/slides/slide' + i + '.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>');
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Default Extension="png" ContentType="image/png"/>' +
      '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
      '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
      '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
      '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
      slides.join('') +
      '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
      '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
      '</Types>';
  }
  const ROOT_RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>' +
    '</Relationships>';

  function presentationXml(slideCount) {
    let ids = '';
    for (let i = 0; i < slideCount; i++) ids += '<p:sldId id="' + (256 + i) + '" r:id="rId' + (i + 2) + '"/>';
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:presentation ' + NS + ' saveSubsetFonts="1">' +
      '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
      '<p:sldIdLst>' + ids + '</p:sldIdLst>' +
      '<p:sldSz cx="' + SLIDE_W + '" cy="' + SLIDE_H + '"/>' +
      '<p:notesSz cx="6858000" cy="9144000"/>' +
      '</p:presentation>';
  }
  function presentationRels(slideCount) {
    let rels = '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>';
    for (let i = 0; i < slideCount; i++) rels += '<Relationship Id="rId' + (i + 2) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide' + (i + 1) + '.xml"/>';
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + rels + '</Relationships>';
  }
  const SLIDE_MASTER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:sldMaster ' + NS + '><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>' +
    '<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>' +
    '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
    '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>' +
    '<p:txStyles><p:titleStyle><a:lvl1pPr algn="ctr"><a:defRPr sz="4400"/></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:bodyStyle><p:otherStyle><a:lvl1pPr><a:defRPr/></a:lvl1pPr></p:otherStyle></p:txStyles>' +
    '</p:sldMaster>';
  const SLIDE_MASTER_RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>' +
    '</Relationships>';
  const SLIDE_LAYOUT = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:sldLayout ' + NS + ' type="blank" preserve="1"><p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>' +
    '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>';
  const SLIDE_LAYOUT_RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>' +
    '</Relationships>';
  const THEME = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Quiz">' +
    '<a:themeElements>' +
    '<a:clrScheme name="Quiz"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>' +
    '<a:dk2><a:srgbClr val="211E1B"/></a:dk2><a:lt2><a:srgbClr val="F9F6F0"/></a:lt2>' +
    '<a:accent1><a:srgbClr val="FA612D"/></a:accent1><a:accent2><a:srgbClr val="A83518"/></a:accent2><a:accent3><a:srgbClr val="245344"/></a:accent3>' +
    '<a:accent4><a:srgbClr val="FFCF56"/></a:accent4><a:accent5><a:srgbClr val="58BBFF"/></a:accent5><a:accent6><a:srgbClr val="7C6BD6"/></a:accent6>' +
    '<a:hlink><a:srgbClr val="FA612D"/></a:hlink><a:folHlink><a:srgbClr val="A83518"/></a:folHlink></a:clrScheme>' +
    '<a:fontScheme name="Quiz"><a:majorFont><a:latin typeface="Pretendard"/><a:ea typeface="Pretendard"/><a:cs typeface=""/></a:majorFont>' +
    '<a:minorFont><a:latin typeface="Pretendard"/><a:ea typeface="Pretendard"/><a:cs typeface=""/></a:minorFont></a:fontScheme>' +
    '<a:fmtScheme name="Quiz">' +
    '<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>' +
    '<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="25400"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="38100"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>' +
    '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
    '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>' +
    '</a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>';
  const CORE_PROPS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    '<dc:title>Quiz</dc:title><dc:creator>Quiz</dc:creator><cp:lastModifiedBy>Quiz</cp:lastModifiedBy></cp:coreProperties>';
  const APP_PROPS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>Quiz</Application></Properties>';

  function emuX(pct) { return Math.round(SLIDE_W * pct / 100); }
  function emuY(pct) { return Math.round(SLIDE_H * pct / 100); }
  function algnOf(a) { return a === 'left' ? 'l' : (a === 'right' ? 'r' : 'ctr'); }
  function anchorOf(v) { return v === 'top' ? 't' : (v === 'bottom' ? 'b' : 'ctr'); }

  function cardXml(id, field, face) {
    const c = field.card;
    if (!c) return '';
    const b = field.box;
    const x = emuX(b.x), y = emuY(b.y), cx = Math.max(1, emuX(b.w)), cy = Math.max(1, emuY(b.h));
    const fill = hex6(c.bg, 'FFFFFF');
    const line = c.border ? hex6(c.border, '000000') : null;
    const lw = Math.max(6350, Math.round((c.borderWidth || 0.4) / 100 * SLIDE_W_PT * 12700));
    const rad = Math.min(50000, Math.max(0, Math.round((c.radius || 1) / 100 * SLIDE_W_PT * 12700 * 0.6)));
    return '<p:sp><p:nvSpPr><p:cNvPr id="' + id + '" name="Card ' + id + '"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="' + x + '" y="' + y + '"/><a:ext cx="' + cx + '" cy="' + cy + '"/></a:xfrm>' +
      '<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val ' + rad + '"/></a:avLst></a:prstGeom>' +
      '<a:solidFill><a:srgbClr val="' + fill + '"/></a:solidFill>' +
      (line ? '<a:ln w="' + lw + '"><a:solidFill><a:srgbClr val="' + line + '"/></a:solidFill></a:ln>' : '<a:ln><a:noFill/></a:ln>') +
      '</p:spPr></p:sp>';
  }

  function textXml(id, field, value, face) {
    const b = field.box;
    // 카드가 있으면 테두리 두께만큼 안쪽으로 살짝 들인다
    const pad = field.card ? 1.2 : 0;
    const x = emuX(b.x) + (field.card ? emuX(pad) : 0);
    const y = emuY(b.y) + (field.card ? emuY(pad) : 0);
    const cx = Math.max(1, emuX(b.w) - (field.card ? emuX(pad * 2) : 0));
    const cy = Math.max(1, emuY(b.h) - (field.card ? emuY(pad * 2) : 0));
    const sz = Math.max(600, Math.round((Number(field.size) || 3) * SLIDE_W_PT * 100 / 100));
    const bold = (field.weight || 700) >= 700 ? ' b="1"' : '';
    const color = hex6(field.color, '211E1B');
    const lines = String(value).split('\n');
    let paras = '';
    for (const ln of lines) {
      paras += '<a:p><a:pPr algn="' + algnOf(field.align) + '"/>' +
        '<a:r><a:rPr lang="ko-KR" sz="' + sz + '"' + bold + ' dirty="0">' +
        '<a:solidFill><a:srgbClr val="' + color + '"/></a:solidFill>' +
        '<a:latin typeface="' + xmlEsc(face) + '"/><a:ea typeface="' + xmlEsc(face) + '"/><a:cs typeface="' + xmlEsc(face) + '"/></a:rPr>' +
        '<a:t>' + xmlEsc(ln) + '</a:t></a:r></a:p>';
    }
    if (!paras) paras = '<a:p><a:endParaRPr lang="ko-KR"/></a:p>';
    return '<p:sp><p:nvSpPr><p:cNvPr id="' + id + '" name="Text ' + id + '"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="' + x + '" y="' + y + '"/><a:ext cx="' + cx + '" cy="' + cy + '"/></a:xfrm>' +
      '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>' +
      '<p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="' + anchorOf(field.valign) + '"><a:normAutofit/></a:bodyPr><a:lstStyle/>' + paras + '</p:txBody></p:sp>';
  }

  function slideXml(bgRelId, fieldXml) {
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:sld ' + NS + '><p:cSld><p:spTree>' +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '<p:pic><p:nvPicPr><p:cNvPr id="2" name="Background"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>' +
      '<p:blipFill><a:blip r:embed="' + bgRelId + '"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
      '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="' + SLIDE_W + '" cy="' + SLIDE_H + '"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>' +
      fieldXml +
      '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>';
  }

  function slideRels(mediaTarget, hasMedia) {
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
      (hasMedia ? '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/' + mediaTarget + '"/>' : '') +
      '</Relationships>';
  }

  /* ── 메인 빌더 ───────────────────────────────────────────────────────── */
  PP.build = async function (opts) {
    // opts: { template, tplBaseUrl, quiz (data), slides (active, sorted), fontId }
    const template = opts.template;
    const OV = window.QuizOverlay;
    const Q = window.Quiz;
    const preset = Q.fontPreset(opts.fontId || opts.quiz.fontFamily);
    const face = FACE_MAP[preset.id] || 'Pretendard';
    const tplBase = opts.tplBaseUrl.replace(/\/$/, '') + '/';
    const active = opts.slides.filter((s) => s.deleted !== true).slice().sort((a, b) => (a.order - b.order));
    const totalPrompts = active.filter((s) => s.kind === 'prompt').length;
    let promptOrd = 0;

    const mediaList = []; // {name, bytes}
    const mediaIndex = {}; // bgFile -> {name, idx}
    async function ensureMedia(bgFile) {
      if (mediaIndex[bgFile]) return mediaIndex[bgFile];
      const res = await fetch(tplBase + template.id + '/' + bgFile, { cache: 'force-cache' });
      if (!res.ok) throw new Error('배경 이미지를 불러오지 못했어요: ' + bgFile);
      const bytes = new Uint8Array(await res.arrayBuffer());
      const idx = mediaList.length + 1;
      const name = 'image' + idx + (bgFile.toLowerCase().endsWith('.jpg') ? '.jpg' : '.png');
      mediaList.push({ name, bytes });
      mediaIndex[bgFile] = { name, idx };
      return mediaIndex[bgFile];
    }

    const files = [];
    const slideParts = [];
    for (let si = 0; si < active.length; si++) {
      const slide = active[si];
      let ordinal = 0;
      let index = 0;
      if (slide.kind === 'prompt') { ordinal = promptOrd; index = promptOrd + 1; promptOrd++; }
      const ctx = {
        data: { title: opts.quiz.title, subtitle: opts.quiz.subtitle, brand: opts.quiz.brand },
        slide: Object.assign({}, slide, { _ordinal: ordinal }),
        index: index, total: totalPrompts, reveal: true, fontPreset: preset,
      };
      const layoutId = OV.layoutIdFor(template, ctx.slide);
      const layout = template.layouts[layoutId];
      const bgFile = template.backgrounds[layout.bg];
      const media = await ensureMedia(bgFile);
      const tokens = OV.buildTokens(template, ctx);
      let fieldXml = '';
      let idCounter = 10;
      (layout.fields || []).forEach((field) => {
        const fv = OV.fieldValue(field, tokens, ctx);
        if (!fv.show) return;
        if (field.card) fieldXml += cardXml(idCounter++, field, face);
        fieldXml += textXml(idCounter++, field, fv.value, face);
      });
      const sIdx = si + 1;
      files.push({ name: 'ppt/slides/slide' + sIdx + '.xml', data: slideXml('rId2', fieldXml) });
      files.push({ name: 'ppt/slides/_rels/slide' + sIdx + '.xml.rels', data: slideRels(media.name, true) });
    }

    // 패키지 구성
    const out = [];
    out.push({ name: '[Content_Types].xml', data: contentTypes(active.length) });
    out.push({ name: '_rels/.rels', data: ROOT_RELS });
    out.push({ name: 'docProps/core.xml', data: CORE_PROPS });
    out.push({ name: 'docProps/app.xml', data: APP_PROPS });
    out.push({ name: 'ppt/presentation.xml', data: presentationXml(active.length) });
    out.push({ name: 'ppt/_rels/presentation.xml.rels', data: presentationRels(active.length) });
    out.push({ name: 'ppt/slideMasters/slideMaster1.xml', data: SLIDE_MASTER });
    out.push({ name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: SLIDE_MASTER_RELS });
    out.push({ name: 'ppt/slideLayouts/slideLayout1.xml', data: SLIDE_LAYOUT });
    out.push({ name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: SLIDE_LAYOUT_RELS });
    out.push({ name: 'ppt/theme/theme1.xml', data: THEME });
    for (const f of files) out.push(f);
    for (const m of mediaList) out.push({ name: 'ppt/media/' + m.name, data: m.bytes });
    return zipStore(out);
  };

  window.QuizPptx = PP;
})();
