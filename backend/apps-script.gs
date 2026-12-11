/**
 * Backend gratuito en Google Apps Script para llega.online/admin.html
 *
 * CONFIGURACIÓN EN PROPIEDADES DEL SCRIPT (Configuración del proyecto -> Propiedades de secuencia de comandos):
 *   - ADMIN_PIN             : Contraseña fuerte (mínimo 10 caracteres, letras + números) para entrar desde el celular
 *   - GITHUB_TOKEN          : Fine-grained Personal Access Token de GitHub con permiso "Contents: Read and write" solo para el repo QR
 *   - GITHUB_OWNER          : Andrew-Favela
 *   - GITHUB_REPO           : QR
 *   - GITHUB_BRANCH         : main
 *   - GOOGLE_PLACES_API_KEY : (Opcional) Solo si algún día quieres respaldo oficial de Google Places API
 */

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_SECONDS = 900; // 15 minutos de bloqueo tras 5 intentos fallidos

function doPost(e) {
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    if (raw.length > 300000) {
      return jsonResponse({ ok: false, error: 'Solicitud demasiado grande (reduce el tamaño del logo si subiste una imagen).' });
    }
    const body = JSON.parse(raw);
    const props = PropertiesService.getScriptProperties();

    // Protección contra fuerza bruta
    const cache = CacheService.getScriptCache();
    const lockedUntil = cache.get('auth_locked');
    if (lockedUntil) {
      return jsonResponse({ ok: false, error: 'Demasiados intentos fallidos. Espera 15 minutos e intenta de nuevo.' });
    }

    const expectedPin = (props.getProperty('ADMIN_PIN') || '').trim();
    if (!expectedPin) {
      return jsonResponse({ ok: false, error: 'Falta configurar ADMIN_PIN en las Propiedades del Script.' });
    }

    const providedPin = String(body.pin || '').trim();
    if (!timingSafeEqual(providedPin, expectedPin)) {
      const fails = Number(cache.get('auth_fails') || '0') + 1;
      cache.put('auth_fails', String(fails), LOCKOUT_SECONDS);
      if (fails >= MAX_FAILED_ATTEMPTS) {
        cache.put('auth_locked', '1', LOCKOUT_SECONDS);
      }
      return jsonResponse({ ok: false, error: 'Contraseña/PIN incorrecto.' });
    }
    cache.remove('auth_fails');

    const action = body.action || 'list';

    if (action === 'list') {
      const gh = readLinksFromGitHub(props);
      return jsonResponse({ ok: true, links: attachPrivateNfcPasswords(gh.links, props) });
    }

    if (action === 'save') {
      const qrId = String(body.id || '').trim();
      const inputUrl = String(body.inputUrl || '').trim();
      const customName = String(body.name || '').trim().slice(0, 120);
      const nfcPassword = String(body.nfcPassword || '').trim().slice(0, 64);
      const convertToReview = body.convertToReview !== false;

      if (!qrId || !/^\d{1,6}$/.test(qrId) || Number(qrId) < 1) {
        return jsonResponse({ ok: false, error: 'El número de QR debe ser un número entero positivo.' });
      }
      if (!inputUrl || inputUrl.length > 2048) {
        return jsonResponse({ ok: false, error: 'Debes pegar el link de Google Maps o una URL válida.' });
      }

      let finalUrl = inputUrl;
      let detectedName = '';
      let placeId = '';

      if (convertToReview) {
        const resolved = resolveGoogleReviewLink(inputUrl, props);
        finalUrl = resolved.reviewUrl;
        detectedName = resolved.businessName || '';
        placeId = resolved.placeId || '';
      } else {
        if (!/^https?:\/\//i.test(finalUrl)) {
          finalUrl = 'https://' + finalUrl;
        }
        if (!isSafeHttpUrl(finalUrl)) {
          return jsonResponse({ ok: false, error: 'Solo se permiten enlaces http:// o https:// válidos.' });
        }
      }

      const finalName = (customName || detectedName || ('QR #' + qrId)).slice(0, 120);

      // Bloqueo de concurrencia para evitar sobreescrituras simultáneas en GitHub
      const lock = LockService.getScriptLock();
      lock.waitLock(15000);
      try {
        const gh = readLinksFromGitHub(props);
        const links = gh.links || {};

        links[qrId] = {
          url: finalUrl,
          name: finalName,
          placeId: placeId || undefined,
          updatedAt: Utilities.formatDate(new Date(), 'America/Mexico_City', 'yyyy-MM-dd HH:mm')
        };

        if (!links[qrId].placeId) delete links[qrId].placeId;

        const commitMsg = 'Activar QR #' + qrId + (finalName ? ' - ' + finalName : '');
        writeLinksToGitHub(props, links, gh.sha, commitMsg);

        // Guardar contraseña del NFC SOLO en Propiedades privadas de Apps Script (NUNCA en GitHub/links.json)
        if (nfcPassword) {
          props.setProperty('NFC_PASS_' + qrId, nfcPassword);
        }
        const savedNfcPassword = props.getProperty('NFC_PASS_' + qrId) || '';

        return jsonResponse({
          ok: true,
          id: qrId,
          url: finalUrl,
          qrUrl: 'https://llega.online/?id=' + qrId,
          name: finalName,
          placeId: placeId,
          nfcPassword: savedNfcPassword,
          links: attachPrivateNfcPasswords(links, props)
        });
      } finally {
        lock.releaseLock();
      }
    }

    if (action === 'get_profile') {
      const qrId = String(body.id || '').trim();
      if (!qrId || !/^\d{1,6}$/.test(qrId) || Number(qrId) < 1) {
        return jsonResponse({ ok: false, error: 'Número de QR inválido.' });
      }
      const file = readJsonFileFromGitHub(props, 'perfiles/' + qrId + '.json');
      return jsonResponse({ ok: true, id: qrId, profile: file.data });
    }

    if (action === 'save_profile') {
      const qrId = String(body.id || '').trim();
      const profile = body.profile && typeof body.profile === 'object' ? Object.assign({}, body.profile) : null;
      const nfcPassword = String(body.nfcPassword || '').trim().slice(0, 64);
      const convertReviewMaps = body.convertReviewMaps !== false;

      if (!qrId || !/^\d{1,6}$/.test(qrId) || Number(qrId) < 1) {
        return jsonResponse({ ok: false, error: 'El número de QR debe ser un número entero positivo.' });
      }
      if (!profile || !String(profile.name || '').trim()) {
        return jsonResponse({ ok: false, error: 'El nombre del negocio es obligatorio.' });
      }

      profile.name = String(profile.name).trim().slice(0, 120);

      // Si pegaron link de Google Maps en reseñas y está activo el conversor, convertirlo a link directo de reseña
      if (profile.reviewUrl && String(profile.reviewUrl).trim() && convertReviewMaps) {
        const rawRev = String(profile.reviewUrl).trim();
        if (isAllowedGoogleMapsUrl(rawRev) || /^ChIJ[A-Za-z0-9_-]{15,}$/.test(rawRev)) {
          const resolved = resolveGoogleReviewLink(rawRev, props);
          profile.reviewUrl = resolved.reviewUrl;
          if (!profile.mapsUrl && /^https?:\/\//i.test(rawRev) && !/writereview/i.test(rawRev)) {
            profile.mapsUrl = rawRev;
          }
        }
      }

      const lock = LockService.getScriptLock();
      lock.waitLock(15000);
      try {
        const profilePath = 'perfiles/' + qrId + '.json';
        const existingProfile = readJsonFileFromGitHub(props, profilePath);
        const profileJson = JSON.stringify(profile, null, 2) + '\n';
        writeRawFileToGitHub(props, profilePath, profileJson, existingProfile.sha, 'Guardar Mini-Web QR #' + qrId + ' - ' + profile.name);

        const gh = readLinksFromGitHub(props);
        const links = gh.links || {};
        const profileUrl = 'https://llega.online/perfil.html?id=' + qrId;
        links[qrId] = {
          type: 'profile',
          url: profileUrl,
          name: profile.name,
          updatedAt: Utilities.formatDate(new Date(), 'America/Mexico_City', 'yyyy-MM-dd HH:mm')
        };

        writeLinksToGitHub(props, links, gh.sha, 'Activar Mini-Web QR #' + qrId + ' - ' + profile.name);

        if (nfcPassword) {
          props.setProperty('NFC_PASS_' + qrId, nfcPassword);
        }
        const savedNfcPassword = props.getProperty('NFC_PASS_' + qrId) || '';

        return jsonResponse({
          ok: true,
          id: qrId,
          type: 'profile',
          url: profileUrl,
          qrUrl: 'https://llega.online/?id=' + qrId,
          name: profile.name,
          nfcPassword: savedNfcPassword,
          links: attachPrivateNfcPasswords(links, props)
        });
      } finally {
        lock.releaseLock();
      }
    }

    return jsonResponse({ ok: false, error: 'Acción no soportada: ' + action });
  } catch (err) {
    return jsonResponse({ ok: false, error: err && err.message ? err.message : String(err) });
  }
}

function attachPrivateNfcPasswords(links, props) {
  const allProps = props.getProperties();
  const merged = {};
  Object.keys(links || {}).forEach(function (id) {
    const val = links[id];
    const entry = typeof val === 'string' ? { url: val, name: '' } : Object.assign({}, val);
    const pass = allProps['NFC_PASS_' + id];
    if (pass) entry.nfcPassword = pass;
    merged[id] = entry;
  });
  return merged;
}

function timingSafeEqual(a, b) {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function isSafeHttpUrl(url) {
  return /^https?:\/\/[^\s<>"{}|\\^`[\]]+$/i.test(url);
}

function isAllowedGoogleMapsUrl(url) {
  const m = url.match(/^https?:\/\/([a-z0-9.-]+)(?:\/|\?|$)/i);
  if (!m) return false;
  const host = m[1].toLowerCase();
  return (
    host === 'maps.app.goo.gl' ||
    host === 'goo.gl' ||
    host === 'maps.google.com' ||
    host === 'www.google.com' ||
    host === 'google.com' ||
    host === 'maps.google.com.mx' ||
    host === 'www.google.com.mx' ||
    host === 'google.com.mx' ||
    host === 'search.google.com'
  );
}

function doGet() {
  return jsonResponse({ ok: true, service: 'llega.online admin backend' });
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ============================================================================
// GOOGLE MAPS -> LINK DE RESEÑA
// ============================================================================

function resolveGoogleReviewLink(input, props) {
  const trimmed = input.trim();

  // 1) Si ya es link de reseña directo
  if (/search\.google\.com\/local\/writereview\?.*placeid=/i.test(trimmed)) {
    const m = trimmed.match(/placeid=([A-Za-z0-9_-]+)/i);
    return {
      reviewUrl: trimmed,
      placeId: m ? m[1] : '',
      businessName: ''
    };
  }

  // 2) Si pegaron directamente un Place ID (ChIJ...)
  if (/^ChIJ[A-Za-z0-9_-]{15,}$/.test(trimmed)) {
    return {
      reviewUrl: 'https://search.google.com/local/writereview?placeid=' + trimmed,
      placeId: trimmed,
      businessName: ''
    };
  }

  // 3) Seguir redirecciones de links cortos (maps.app.goo.gl / goo.gl/maps)
  const finalUrl = followRedirects(trimmed);
  let businessName = extractBusinessNameFromUrl(finalUrl);

  // 4) Buscar Place ID directo en la URL final
  let placeId = extractPlaceIdFromUrl(finalUrl);

  // 5) Si no vino en la URL, leer el HTML de Google Maps y extraer el ChIJ...
  if (!placeId) {
    const htmlInfo = fetchPlaceIdFromHtml(finalUrl);
    if (htmlInfo.placeId) placeId = htmlInfo.placeId;
    if (!businessName && htmlInfo.businessName) businessName = htmlInfo.businessName;
  }

  // 6) Respaldo opcional con Google Places API (New) si está configurada la key
  if (!placeId) {
    const apiKey = (props.getProperty('GOOGLE_PLACES_API_KEY') || '').trim();
    if (apiKey && businessName) {
      const apiResult = lookupPlaceIdViaApi(businessName, finalUrl, apiKey);
      if (apiResult.placeId) placeId = apiResult.placeId;
      if (!businessName && apiResult.businessName) businessName = apiResult.businessName;
    }
  }

  if (!placeId) {
    throw new Error(
      'No se pudo extraer el Place ID de este enlace de Google Maps. ' +
      'Asegúrate de compartir el perfil del negocio (no una dirección genérica) o desactiva "Generar link de reseña" para guardar el enlace tal cual.'
    );
  }

  return {
    reviewUrl: 'https://search.google.com/local/writereview?placeid=' + placeId,
    placeId: placeId,
    businessName: businessName
  };
}

function followRedirects(url) {
  let current = url;
  if (!/^https?:\/\//i.test(current)) {
    current = 'https://' + current;
  }
  if (!isAllowedGoogleMapsUrl(current)) {
    throw new Error('Solo se aceptan enlaces oficiales de Google Maps cuando está activada la conversión a reseña.');
  }

  for (let i = 0; i < 8; i++) {
    if (!isAllowedGoogleMapsUrl(current)) {
      throw new Error('Redirección bloqueada: el enlace no apunta a un dominio oficial de Google Maps.');
    }
    const res = UrlFetchApp.fetch(current, {
      followRedirects: false,
      muteHttpExceptions: true,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'es-MX,es;q=0.9,en;q=0.8'
      }
    });
    const code = res.getResponseCode();
    if (code >= 300 && code < 400) {
      const headers = res.getAllHeaders();
      const loc = headers['Location'] || headers['location'];
      if (!loc) break;
      current = loc.startsWith('http') ? loc : resolveRelativeUrl(current, loc);
    } else {
      break;
    }
  }
  return current;
}

function resolveRelativeUrl(base, rel) {
  const m = base.match(/^(https?:\/\/[^\/]+)/i);
  const origin = m ? m[1] : '';
  return rel.startsWith('/') ? origin + rel : origin + '/' + rel;
}

function extractPlaceIdFromUrl(url) {
  const patterns = [
    /!19s(ChIJ[A-Za-z0-9_-]{15,})/,
    /[?&]place_id=(ChIJ[A-Za-z0-9_-]{15,})/i,
    /[?&]query_place_id=(ChIJ[A-Za-z0-9_-]{15,})/i,
    /(ChIJ[A-Za-z0-9_-]{20,})/
  ];
  for (let i = 0; i < patterns.length; i++) {
    const m = url.match(patterns[i]);
    if (m) return m[1];
  }

  // Links de iPhone (?g_st=ic) y Android/Web traen ftid=0x...:0x... o !1s0x...:0x...
  const ftidMatch = url.match(/(?:ftid=|!1s)0x([0-9a-fA-F]{1,16})(?::|%3A)0x([0-9a-fA-F]{1,16})/i);
  if (ftidMatch) {
    return ftidToPlaceId(ftidMatch[1], ftidMatch[2]);
  }
  return '';
}

function ftidToPlaceId(hex1, hex2) {
  const bytes = [0x0a, 0x12, 0x09]
    .concat(hexToLittleEndianBytes(hex1))
    .concat([0x11])
    .concat(hexToLittleEndianBytes(hex2));
  const signed = bytes.map(function (b) { return b > 127 ? b - 256 : b; });
  return Utilities.base64EncodeWebSafe(signed).replace(/=+$/, '');
}

function hexToLittleEndianBytes(hex) {
  let padded = hex.toLowerCase();
  while (padded.length < 16) padded = '0' + padded;
  const out = [];
  for (let i = 14; i >= 0; i -= 2) {
    out.push(parseInt(padded.slice(i, i + 2), 16));
  }
  return out;
}

function extractBusinessNameFromUrl(url) {
  const m = url.match(/\/maps\/place\/([^\/@?]+)/i);
  if (m) {
    try {
      return decodeURIComponent(m[1].replace(/\+/g, ' ')).trim();
    } catch (e) {
      return m[1].replace(/\+/g, ' ').trim();
    }
  }
  // Formato de compartir desde iPhone: ?q=NOMBRE+DEL+NEGOCIO,+Direccion...
  const qm = url.match(/[?&]q=([^&]+)/i);
  if (qm) {
    try {
      const full = decodeURIComponent(qm[1].replace(/\+/g, ' ')).trim();
      return full.split(',')[0].trim();
    } catch (e) {
      return qm[1].replace(/\+/g, ' ').split(',')[0].trim();
    }
  }
  return '';
}

function fetchPlaceIdFromHtml(url) {
  if (!isAllowedGoogleMapsUrl(url)) {
    throw new Error('Dominio no permitido para extracción de Google Maps.');
  }
  const res = UrlFetchApp.fetch(url, {
    followRedirects: true,
    muteHttpExceptions: true,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      'Accept-Language': 'es-MX,es;q=0.9,en;q=0.8',
      'Cookie': 'CONSENT=YES+cb.20210720-07-p0.es+FX+410'
    }
  });
  const html = res.getContentText('UTF-8') || '';

  let businessName = '';
  const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
  if (titleMatch) {
    businessName = titleMatch[1]
      .replace(/\s*-\s*Google Maps\s*$/i, '')
      .replace(/&amp;/g, '&')
      .replace(/&#39;/g, "'")
      .trim();
  }

  // Buscar Place IDs (ChIJ...) embebidos en el payload JSON de Google Maps
  const matches = html.match(/ChIJ[A-Za-z0-9_-]{20,38}/g) || [];
  if (matches.length > 0) {
    // Contar frecuencia: el Place ID principal del negocio suele repetirse varias veces
    const counts = {};
    let best = matches[0];
    let bestCount = 0;
    for (let i = 0; i < matches.length; i++) {
      const id = matches[i];
      counts[id] = (counts[id] || 0) + 1;
      if (counts[id] > bestCount) {
        bestCount = counts[id];
        best = id;
      }
    }
    return { placeId: best, businessName: businessName };
  }

  return { placeId: '', businessName: businessName };
}

function lookupPlaceIdViaApi(query, url, apiKey) {
  const payload = { textQuery: query };
  const coordMatch = url.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (coordMatch) {
    payload.locationBias = {
      circle: {
        center: {
          latitude: parseFloat(coordMatch[1]),
          longitude: parseFloat(coordMatch[2])
        },
        radius: 500.0
      }
    };
  }

  const res = UrlFetchApp.fetch('https://places.googleapis.com/v1/places:searchText', {
    method: 'post',
    contentType: 'application/json',
    muteHttpExceptions: true,
    headers: {
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': 'places.id,places.displayName'
    },
    payload: JSON.stringify(payload)
  });

  if (res.getResponseCode() !== 200) return { placeId: '', businessName: '' };
  const data = JSON.parse(res.getContentText('UTF-8'));
  const first = data && data.places && data.places[0];
  return {
    placeId: first ? first.id : '',
    businessName: first && first.displayName ? first.displayName.text : ''
  };
}

// ============================================================================
// GITHUB API (Leer y actualizar links.json en Andrew-Favela/QR)
// ============================================================================

function getGitHubConfig(props) {
  const token = (props.getProperty('GITHUB_TOKEN') || '').trim();
  const owner = (props.getProperty('GITHUB_OWNER') || 'Andrew-Favela').trim();
  const repo = (props.getProperty('GITHUB_REPO') || 'QR').trim();
  const branch = (props.getProperty('GITHUB_BRANCH') || 'main').trim();

  if (!token) {
    throw new Error('Falta configurar GITHUB_TOKEN en las Propiedades del Script.');
  }
  return { token, owner, repo, branch };
}

function readJsonFileFromGitHub(props, filePath) {
  const cfg = getGitHubConfig(props);
  const apiUrl = 'https://api.github.com/repos/' + cfg.owner + '/' + cfg.repo + '/contents/' + filePath + '?ref=' + encodeURIComponent(cfg.branch);

  const res = UrlFetchApp.fetch(apiUrl, {
    method: 'get',
    muteHttpExceptions: true,
    headers: {
      'Authorization': 'Bearer ' + cfg.token,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'llega-online-admin'
    }
  });

  const code = res.getResponseCode();
  if (code === 404) {
    return { data: null, sha: null };
  }
  if (code !== 200) {
    throw new Error('Error leyendo GitHub (' + code + '): ' + res.getContentText());
  }

  const fileData = JSON.parse(res.getContentText('UTF-8'));
  const decoded = Utilities.newBlob(Utilities.base64Decode(fileData.content.replace(/\s/g, ''))).getDataAsString('UTF-8');
  return {
    data: JSON.parse(decoded || '{}'),
    sha: fileData.sha
  };
}

function writeRawFileToGitHub(props, filePath, contentStr, sha, message) {
  const cfg = getGitHubConfig(props);
  const apiUrl = 'https://api.github.com/repos/' + cfg.owner + '/' + cfg.repo + '/contents/' + filePath;

  const base64Content = Utilities.base64Encode(Utilities.newBlob(contentStr, 'application/json', filePath).getBytes());

  const payload = {
    message: message,
    content: base64Content,
    branch: cfg.branch
  };
  if (sha) payload.sha = sha;

  const res = UrlFetchApp.fetch(apiUrl, {
    method: 'put',
    contentType: 'application/json',
    muteHttpExceptions: true,
    headers: {
      'Authorization': 'Bearer ' + cfg.token,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'llega-online-admin'
    },
    payload: JSON.stringify(payload)
  });

  const code = res.getResponseCode();
  if (code !== 200 && code !== 201) {
    throw new Error('Error guardando en GitHub (' + code + '): ' + res.getContentText());
  }
}

function readLinksFromGitHub(props) {
  const cfg = getGitHubConfig(props);
  const apiUrl = 'https://api.github.com/repos/' + cfg.owner + '/' + cfg.repo + '/contents/links.json?ref=' + encodeURIComponent(cfg.branch);

  const res = UrlFetchApp.fetch(apiUrl, {
    method: 'get',
    muteHttpExceptions: true,
    headers: {
      'Authorization': 'Bearer ' + cfg.token,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'llega-online-admin'
    }
  });

  const code = res.getResponseCode();
  if (code === 404) {
    return { links: {}, sha: null };
  }
  if (code !== 200) {
    throw new Error('Error leyendo GitHub (' + code + '): ' + res.getContentText());
  }

  const fileData = JSON.parse(res.getContentText('UTF-8'));
  const decoded = Utilities.newBlob(Utilities.base64Decode(fileData.content.replace(/\s/g, ''))).getDataAsString('UTF-8');
  return {
    links: JSON.parse(decoded || '{}'),
    sha: fileData.sha
  };
}

function writeLinksToGitHub(props, links, sha, message) {
  const cfg = getGitHubConfig(props);
  const apiUrl = 'https://api.github.com/repos/' + cfg.owner + '/' + cfg.repo + '/contents/links.json';

  // Ordenar las llaves numéricamente para mantener links.json limpio
  const sorted = {};
  Object.keys(links)
    .sort((a, b) => Number(a) - Number(b))
    .forEach(k => { sorted[k] = links[k]; });

  const jsonStr = JSON.stringify(sorted, null, 2) + '\n';
  const base64Content = Utilities.base64Encode(Utilities.newBlob(jsonStr, 'application/json', 'links.json').getBytes());

  const payload = {
    message: message,
    content: base64Content,
    branch: cfg.branch
  };
  if (sha) payload.sha = sha;

  const res = UrlFetchApp.fetch(apiUrl, {
    method: 'put',
    contentType: 'application/json',
    muteHttpExceptions: true,
    headers: {
      'Authorization': 'Bearer ' + cfg.token,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'llega-online-admin'
    },
    payload: JSON.stringify(payload)
  });

  const code = res.getResponseCode();
  if (code !== 200 && code !== 201) {
    throw new Error('Error guardando en GitHub (' + code + '): ' + res.getContentText());
  }
}
