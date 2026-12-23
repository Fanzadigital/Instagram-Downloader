#!/usr/bin/env node
/**
 * Scraper Instagram berbasis SnapInsta (https://snapinsta.to)
 * + metadata postingan dari halaman publik Instagram.
 *
 * Data yang diambil:
 *   - media: image / video / audio (link download SnapInsta + link CDN langsung)
 *   - download media, dan download MP3 (ekstrak audio dari video via ffmpeg)
 *   - username, full_name, user_id, is_verified, is_private, profile_pic_url
 *   - caption, taken_at (unix), posted_at (ISO UTC), posted_at_wib (WIB)
 *   - like_count, comment_count, repost_count, share_count, play_count, view_count
 *   - media_type, product_type, type (image/video/carousel), coauthors, location
 *   - carousel: semua slide (image/video) beserta URL kualitas terbaik
 *
 * Catatan: jumlah repost/share/play memang tidak selalu tersedia di halaman
 * publik Instagram (logged-out), jadi field-nya bisa bernilai null.
 *
 * Standalone, tanpa dependency eksternal. Node >= 18.
 *
 * Pemakaian sebagai module (ESM):
 *   import { scrapeInstagram, extractInstagramUrl, downloadMedia, downloadMp3 } from './snapinsta.js'
 *   const data = await scrapeInstagram('https://www.instagram.com/reel/DKPtUL_S9Nh/')
 *   console.log(data.username, data.full_name, data.like_count, data.posted_at)
 *   console.log(data.media, data.audio_urls)
 *   await downloadMedia(data.media, { outDir: './downloads' })
 *   await downloadMp3(data, { outDir: './downloads' })
 *
 * Pemakaian lewat CLI:
 *   node snapinsta.js <url-instagram>
 *   node snapinsta.js https://www.instagram.com/reel/DKPtUL_S9Nh/
 *   node snapinsta.js https://www.instagram.com/p/DRQIo8YEesO/ --download --out ./downloads
 *   node snapinsta.js https://www.instagram.com/reel/DKPtUL_S9Nh/ --mp3 --out ./downloads
 *   node snapinsta.js <url> --timeout 45000
 *   node snapinsta.js --help
 *
 * Opsi CLI:
 *   --download       unduh semua media ke folder --out
 *   --mp3            ekstrak audio video jadi MP3 (butuh ffmpeg) ke folder --out
 *   --out DIR        folder tujuan download (default: .)
 *   --timeout MS     timeout request dalam ms (default: 30000)
 */

import fs from 'node:fs'
import path from 'node:path'
import http2 from 'node:http2'
import zlib from 'node:zlib'
import { spawn } from 'node:child_process'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
const GOOGLEBOT_UA =
  'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'
const SNAPINSTA_HOST = 'https://snapinsta.to'
const IG_REGEX =
  /https?:\/\/(?:www\.)?instagram\.com\/(?:[A-Za-z0-9_.]+\/)?(?:p|reel|reels|tv|stories)\/[^\s]+/i
const MIN_INTERVAL_MS = 2500
const BASE_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ+/'
const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
}

let lastRequestAt = 0
let requestQueue = Promise.resolve()

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function enqueue(task) {
  const run = requestQueue.then(async () => {
    const wait = Math.max(0, lastRequestAt + MIN_INTERVAL_MS - Date.now())
    if (wait > 0) await sleep(wait)
    lastRequestAt = Date.now()
    return task()
  })
  requestQueue = run.catch(() => {})
  return run
}

function decompress(buffer, encoding) {
  const kind = String(encoding || '').toLowerCase()
  try {
    if (kind.includes('br')) return zlib.brotliDecompressSync(buffer)
    if (kind.includes('gzip')) return zlib.gunzipSync(buffer)
    if (kind.includes('deflate')) return zlib.inflateSync(buffer)
  } catch {
    return buffer
  }
  return buffer
}

function http2Request(origin, target, { method = 'GET', headers = {}, body, timeout = 30000 } = {}) {
  const parsed = new URL(target, origin)
  const authority = parsed.host
  const requestPath = `${parsed.pathname}${parsed.search}`
  return new Promise((resolve, reject) => {
    let settled = false
    const session = http2.connect(parsed.origin)
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { session.close() } catch {}
      fn(value)
    }
    const timer = setTimeout(
      () => finish(reject, new Error(`Timeout ${timeout}ms: ${target}`)),
      timeout
    )
    session.on('error', (err) => finish(reject, err))
    session.on('goaway', () => finish(reject, new Error('Koneksi HTTP/2 ditutup server')))
    const requestHeaders = {
      ':method': method,
      ':path': requestPath,
      ':authority': authority,
      ':scheme': parsed.protocol.replace(':', ''),
      'user-agent': UA,
      'accept-language': 'en-US,en;q=0.9',
      'accept-encoding': 'gzip, deflate, br',
    }
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined || value === null) continue
      requestHeaders[key.toLowerCase()] = String(value)
    }
    if (body !== undefined && body !== null) {
      requestHeaders['content-length'] = String(Buffer.byteLength(body))
    }
    let request
    try {
      request = session.request(requestHeaders)
    } catch (err) {
      finish(reject, err)
      return
    }
    let status = 0
    let responseHeaders = {}
    const chunks = []
    request.on('response', (received) => {
      status = Number(received[':status']) || 0
      responseHeaders = received
    })
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    request.on('end', () => {
      const raw = Buffer.concat(chunks)
      finish(resolve, {
        status,
        headers: responseHeaders,
        body: decompress(raw, responseHeaders['content-encoding']).toString('utf8'),
      })
    })
    request.on('error', (err) => finish(reject, err))
    request.end(body === undefined || body === null ? undefined : body)
  })
}

async function requestText(url, { headers = {}, method = 'GET', body, timeout = 30000 } = {}) {
  const origin = new URL(url).origin
  let target = url
  for (let hop = 0; hop < 5; hop++) {
    const res = await http2Request(origin, target, { method, headers, body, timeout })
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      target = new URL(res.headers.location, target).toString()
      if (res.status !== 307 && res.status !== 308) {
        method = 'GET'
        body = undefined
      }
      continue
    }
    if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`)
    return res.body
  }
  throw new Error('Terlalu banyak redirect')
}

function formEncode(pairs) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(pairs)) params.append(key, value ?? '')
  return params.toString()
}

function decodeEntities(text) {
  if (!text || !text.includes('&')) return text
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, entity) => {
    if (entity[0] === '#') {
      const isHex = entity[1] === 'x' || entity[1] === 'X'
      const code = parseInt(isHex ? entity.slice(2) : entity.slice(1), isHex ? 16 : 10)
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match
      try { return String.fromCodePoint(code) } catch { return match }
    }
    const named = NAMED_ENTITIES[entity.toLowerCase()]
    return named === undefined ? match : named
  })
}

function convertBase(digits, from, to) {
  const source = BASE_ALPHABET.slice(0, from)
  const target = BASE_ALPHABET.slice(0, to)
  const chars = Array.from(String(digits)).reverse()
  let value = 0
  for (let position = 0; position < chars.length; position++) {
    const digit = source.indexOf(chars[position])
    if (digit !== -1) value += digit * Math.pow(from, position)
  }
  if (value <= 0) return '0'
  let result = ''
  while (value > 0) {
    result = target[value % to] + result
    value = Math.floor(value / to)
  }
  return result
}

function deobfuscate(payload, mapping, offset, base) {
  let output = ''
  let index = 0
  const separator = mapping[base]
  while (index < payload.length) {
    let chunk = ''
    while (index < payload.length && payload[index] !== separator) {
      chunk += payload[index]
      index++
    }
    for (let digit = 0; digit < mapping.length; digit++) {
      chunk = chunk.split(mapping[digit]).join(String(digit))
    }
    const code = parseInt(convertBase(chunk, base, 10), 10) - offset
    if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) {
      throw new Error('Payload SnapInsta tidak dapat didekode')
    }
    output += String.fromCodePoint(code)
    index++
  }
  return output
}

function extractEvalPayload(code) {
  const match =
    /eval\(function\(h,u,n,t,e,r\)\{[\s\S]*?\}\("([\s\S]*?)",(\d+),"([^"]*)",(\d+),(\d+),(\d+)\)\)\s*;?\s*$/.exec(
      code
    )
  if (!match) return null
  return {
    payload: match[1],
    mapping: match[3],
    offset: Number(match[4]),
    base: Number(match[5]),
  }
}

function unwrapInnerHtml(decoded) {
  const match = /innerHTML = "([\s\S]*)";/.exec(decoded)
  const inner = match ? match[1] : decoded
  return inner.split('\\"').join('"')
}

function safeDecodeUri(value) {
  try { return decodeURIComponent(value) } catch { return value }
}

function validUrl(value) {
  if (typeof value !== 'string' || !value) return false
  try {
    const parsed = new URL(value)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.host)
  } catch {
    return false
  }
}

export function extractInstagramUrl(text) {
  if (!text) return null
  const match = String(text).match(IG_REGEX)
  return match ? match[0].replace(/[).,;'"]+$/, '') : null
}

export function normalizeInstagramUrl(value) {
  const parsed = new URL(value)
  parsed.hash = ''
  parsed.search = ''
  parsed.protocol = 'https:'
  parsed.hostname = 'www.instagram.com'
  return parsed.toString().replace(/\/$/, '')
}

function parseTarget(value) {
  const url = normalizeInstagramUrl(value)
  const parsed = new URL(url)
  const post = /\/(p|reel|reels|tv)\/([A-Za-z0-9_-]+)/.exec(parsed.pathname)
  if (post) {
    return {
      kind: post[1],
      shortcode: post[2],
      url,
      canonical: `https://www.instagram.com/p/${post[2]}/`,
    }
  }
  const story = /\/stories\/([A-Za-z0-9_.]+)\/(\d+)/.exec(parsed.pathname)
  if (story) {
    return {
      kind: 'stories',
      shortcode: null,
      username: story[1],
      storyId: story[2],
      url,
      canonical: url,
    }
  }
  return { kind: 'unknown', shortcode: null, url, canonical: url }
}

async function getSnapToken() {
  const html = await requestText(`${SNAPINSTA_HOST}/`)
  const token = /k_token="([^"]*)"/.exec(html)
  const expiry = /k_exp="([^"]*)"/.exec(html)
  if (!token || !expiry) throw new Error('token SnapInsta tidak ditemukan')
  return { token: token[1], expiry: expiry[1] }
}

async function getCfToken(url) {
  try {
    const body = formEncode({ url })
    const text = await requestText(`${SNAPINSTA_HOST}/api/userverify`, {
      method: 'POST',
      headers: {
        Referer: `${SNAPINSTA_HOST}/en/media`,
        Origin: SNAPINSTA_HOST,
        'X-Requested-With': 'XMLHttpRequest',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Accept: '*/*',
      },
      body,
    })
    return JSON.parse(text).token || ''
  } catch {
    return ''
  }
}

function parseItems(html) {
  const results = []
  const chunks = html.split('<li>').slice(1)
  for (const chunk of chunks) {
    const isVideo = chunk.includes('icon-dlvideo')
    const isImage = chunk.includes('icon-dlimage')
    const isAudio = chunk.includes('icon-dlaudio') || chunk.includes('icon-dlmusic')
    if (!isVideo && !isImage && !isAudio) continue
    let url = ''
    let match = /href="(https[^"]*dl\.snapcdn[^"]*)"/.exec(chunk)
    if (match) {
      url = safeDecodeUri(match[1])
    } else {
      match = /<option value="(https[^"]*dl\.snapcdn[^"]*)"/.exec(chunk)
      if (match) url = safeDecodeUri(match[1])
    }
    let original = ''
    let filename = ''
    try {
      const tokenPart = url.split('token=')[1]
      let payload = tokenPart.split('.')[1]
      payload += '='.repeat((4 - (payload.length % 4)) % 4)
      const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
      original = decoded.url || ''
      filename = decoded.filename || ''
    } catch {}
    if (url) {
      results.push({
        type: isAudio ? 'audio' : isVideo ? 'video' : 'image',
        url: decodeEntities(url),
        original,
        filename,
      })
    }
  }
  const seen = new Set(results.map((item) => item.url))
  for (const match of html.matchAll(/<(?:audio|source)\b[^>]*\bsrc="([^"]+)"/gi)) {
    const url = decodeEntities(match[1])
    if (!validUrl(url) || seen.has(url)) continue
    results.push({ type: 'audio', url, original: '', filename: '' })
    seen.add(url)
  }
  for (const match of html.matchAll(/<a\b[^>]*href="([^"]+\.(?:mp3|m4a|aac|ogg)(?:\?[^"]*)?)"[^>]*>/gi)) {
    const url = decodeEntities(match[1])
    if (!validUrl(url) || seen.has(url)) continue
    results.push({ type: 'audio', url, original: '', filename: '' })
    seen.add(url)
  }
  return results
}

async function scrapeSnapMedia(url) {
  return enqueue(async () => {
    const { token, expiry } = await getSnapToken()
    await sleep(1000)
    const cfToken = await getCfToken(url)
    await sleep(1000)
    const body = formEncode({
      k_exp: expiry,
      k_token: token,
      q: url,
      t: 'media',
      lang: 'en',
      v: 'v2',
      cftoken: cfToken,
    })
    const text = await requestText(`${SNAPINSTA_HOST}/api/ajaxSearch`, {
      method: 'POST',
      headers: {
        Referer: `${SNAPINSTA_HOST}/`,
        Origin: SNAPINSTA_HOST,
        'X-Requested-With': 'XMLHttpRequest',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Accept: '*/*',
      },
      body,
      timeout: 45000,
    })
    const data = JSON.parse(text)
    if (data.status !== 'ok') throw new Error(data.mess || 'SnapInsta menolak permintaan')
    const code = data.data || ''
    if (!code) throw new Error('Data media kosong')
    let html
    const payload = extractEvalPayload(code)
    if (payload) {
      const decoded = deobfuscate(payload.payload, payload.mapping, payload.offset, payload.base)
      html = unwrapInnerHtml(decoded)
    } else if (/<li\b|snapcdn|download-box/i.test(code)) {
      html = code
    } else {
      throw new Error('Format respons SnapInsta tidak dikenali')
    }
    return parseItems(html)
  })
}

function cleanText(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\u00a0/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .trim()
}

function numericField(object, names) {
  for (const name of names) {
    const value = object ? object[name] : undefined
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number(value)
  }
  return null
}

function deepNumericField(root, names) {
  const direct = numericField(root, names)
  if (direct !== null) return direct
  const queue = [root]
  let visited = 0
  while (queue.length && visited < 5000) {
    const current = queue.shift()
    visited++
    if (!current || typeof current !== 'object') continue
    if (Array.isArray(current)) {
      for (const item of current) if (item && typeof item === 'object') queue.push(item)
      continue
    }
    const found = numericField(current, names)
    if (found !== null) return found
    for (const value of Object.values(current)) {
      if (value && typeof value === 'object') queue.push(value)
    }
  }
  return null
}

function pickImage(media) {
  const candidates = media && media.image_versions2 && media.image_versions2.candidates
  if (Array.isArray(candidates) && candidates.length) {
    const sorted = candidates
      .filter((item) => item && typeof item.url === 'string')
      .map((item) => ({
        url: item.url,
        width: Number(item.width) || Number(media.original_width) || null,
        height: Number(item.height) || Number(media.original_height) || null,
      }))
      .sort(
        (a, b) =>
          (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0)
      )
    if (sorted.length) return sorted[0]
  }
  if (media && typeof media.display_uri === 'string') {
    return {
      url: media.display_uri,
      width: Number(media.original_width) || null,
      height: Number(media.original_height) || null,
    }
  }
  return null
}

function pickVideos(media) {
  const versions = media && Array.isArray(media.video_versions) ? media.video_versions : []
  return versions
    .filter((item) => item && typeof item.url === 'string')
    .map((item) => ({
      url: item.url,
      width: Number(item.width) || Number(media.original_width) || null,
      height: Number(item.height) || Number(media.original_height) || null,
      quality_type: item.type ?? null,
    }))
    .sort(
      (a, b) =>
        (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0)
    )
}

function extractDirectMedia(object) {
  const directMedia = []
  const images = []
  const videos = []
  const slides =
    Array.isArray(object.carousel_media) && object.carousel_media.length
      ? object.carousel_media
      : [object]
  for (const slide of slides) {
    if (!slide || typeof slide !== 'object') continue
    const image = pickImage(slide)
    const slideVideos = pickVideos(slide)
    if (slideVideos.length) {
      const best = slideVideos[0]
      for (const video of slideVideos) {
        videos.push({ ...video, thumbnail: image ? image.url : null })
      }
      directMedia.push({
        type: 'video',
        url: best.url,
        width: best.width,
        height: best.height,
        thumbnail: image ? image.url : null,
      })
    } else if (image) {
      images.push(image)
      directMedia.push({ type: 'image', ...image })
    }
  }
  return { direct_media: directMedia, images, videos }
}

function extractAudioUrls(object) {
  const roots = [
    object.clips_metadata,
    object.music_metadata,
    object.music_info,
    object.music_asset_info,
    object.original_sound_info,
    object.music_attribution_info,
    object.audio,
    object.seo_original_audio,
    object.audio_url ? { audio_url: object.audio_url } : null,
  ]
  const urls = []
  for (const root of roots) {
    if (!root) continue
    const queue = [root]
    let visited = 0
    while (queue.length && visited < 2000) {
      const current = queue.shift()
      visited++
      if (!current || typeof current !== 'object') continue
      if (Array.isArray(current)) {
        for (const item of current) if (item && typeof item === 'object') queue.push(item)
        continue
      }
      for (const key of ['progressive_download_url', 'audio_asset_url', 'audio_url', 'audio_src']) {
        const value = current[key]
        if (validUrl(value) && !urls.includes(value)) urls.push(value)
      }
      for (const value of Object.values(current)) {
        if (value && typeof value === 'object') queue.push(value)
      }
    }
  }
  return urls
}

function extractJsonScripts(html) {
  const scripts = []
  const re = /<script[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi
  let match
  while ((match = re.exec(html)) !== null) {
    const text = match[1].trim()
    if (!text) continue
    try {
      scripts.push(JSON.parse(text))
    } catch {}
  }
  return scripts
}

function findPostObject(scripts, shortcode) {
  let best = null
  const visit = (value, depth) => {
    if (!value || typeof value !== 'object' || depth > 80) return
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    const hasMediaShape =
      value.like_count !== undefined ||
      value.taken_at !== undefined ||
      value.media_type !== undefined ||
      value.carousel_media !== undefined
    if (hasMediaShape && value.media_type !== undefined) {
      const isExact = value.code === shortcode
      const hasStats = value.like_count !== undefined || value.taken_at !== undefined
      if (isExact || (hasStats && value.pk !== undefined)) {
        let score = 0
        if (isExact) score += 20
        if (value.user) score += 4
        if (value.pk !== undefined) score += 2
        if (value.carousel_media) score += 2
        if (value.taken_at !== undefined) score += 2
        if (value.like_count !== undefined) score += 2
        if (!best || score > best.score) best = { score, object: value }
      }
    }
    for (const child of Object.values(value)) visit(child, depth + 1)
  }
  for (const script of scripts) visit(script, 0)
  return best ? best.object : null
}

function getMediaTypeLabel(mediaType) {
  if (mediaType === 1) return 'image'
  if (mediaType === 2) return 'video'
  if (mediaType === 8) return 'carousel'
  return null
}

function parsePostObject(object, shortcode) {
  const user =
    object.user && typeof object.user === 'object'
      ? object.user
      : object.owner && typeof object.owner === 'object'
        ? object.owner
        : {}
  const captionRaw =
    typeof object.caption === 'object' && object.caption
      ? object.caption.text
      : object.caption
  const caption = cleanText(
    typeof captionRaw === 'string'
      ? captionRaw
      : object.edge_media_to_caption &&
          Array.isArray(object.edge_media_to_caption.edges)
        ? object.edge_media_to_caption.edges
            .map((edge) => edge && edge.node && edge.node.text)
            .filter(Boolean)
            .join('\n')
        : ''
  )
  const captionCreatedAt =
    object.caption && typeof object.caption === 'object'
      ? numericField(object.caption, ['created_at'])
      : null
  const takenAt =
    numericField(object, ['taken_at', 'taken_at_timestamp']) ?? captionCreatedAt
  const mediaType = numericField(object, ['media_type'])
  const direct = extractDirectMedia(object)
  const coauthors = (Array.isArray(object.coauthor_producers)
    ? object.coauthor_producers
    : []
  )
    .map((item) => {
      const author = item && item.user && typeof item.user === 'object' ? item.user : item || {}
      return {
        username: author.username || null,
        full_name: author.full_name || null,
        user_id: author.pk !== undefined ? String(author.pk) : author.id !== undefined ? String(author.id) : null,
        is_verified:
          typeof author.is_verified === 'boolean' ? author.is_verified : null,
      }
    })
    .filter((item) => item.username || item.full_name)

  const locationRaw = object.location && typeof object.location === 'object' ? object.location : null
  const location = locationRaw
    ? {
        name: locationRaw.name || null,
        id: locationRaw.pk !== undefined ? String(locationRaw.pk) : locationRaw.id !== undefined ? String(locationRaw.id) : null,
        address: locationRaw.address || null,
        city: locationRaw.city || null,
        latitude: locationRaw.lat ?? null,
        longitude: locationRaw.lng ?? null,
      }
    : null

  const profilePic = user.profile_pic_url || user.profile_pic_url_hd || null

  return {
    pk: object.pk !== undefined ? String(object.pk) : null,
    shortcode: object.code || shortcode || null,
    media_type: mediaType,
    product_type: object.product_type || null,
    type: getMediaTypeLabel(mediaType),
    is_video: mediaType === 2 ? true : mediaType === 1 ? false : null,
    username: user.username || null,
    full_name: cleanText(user.full_name) || null,
    user_id: user.pk !== undefined ? String(user.pk) : user.id !== undefined ? String(user.id) : null,
    is_verified: typeof user.is_verified === 'boolean' ? user.is_verified : null,
    is_private: typeof user.is_private === 'boolean' ? user.is_private : null,
    profile_pic_url: profilePic,
    caption,
    taken_at: takenAt,
    like_count: numericField(object, ['like_count']),
    comment_count: numericField(object, ['comment_count']),
    repost_count: deepNumericField(object, ['repost_count']),
    share_count: deepNumericField(object, ['share_count']),
    play_count: deepNumericField(object, [
      'play_count',
      'ig_play_count',
      'video_play_count',
    ]),
    view_count: deepNumericField(object, [
      'view_count',
      'video_view_count',
      'media_view_count',
    ]),
    coauthors,
    location,
    accessibility_caption: object.accessibility_caption || null,
    direct_media: direct.direct_media,
    images: direct.images,
    videos: direct.videos,
    audio_urls: extractAudioUrls(object),
  }
}

async function fetchMetaFromPage(pageUrl, shortcode, timeout) {
  const html = await requestText(pageUrl, {
    headers: {
      'Accept-Language': 'en-US,en;q=0.9',
      Accept: 'text/html,application/xhtml+xml,*/*',
      'User-Agent': GOOGLEBOT_UA,
    },
    timeout,
  })
  const scripts = extractJsonScripts(html)
  const object = findPostObject(scripts, shortcode)
  if (!object) return null
  return parsePostObject(object, shortcode)
}

async function fetchOEmbedMeta(target, timeout) {
  const endpoint = `https://www.instagram.com/api/v1/oembed/?url=${encodeURIComponent(target.canonical)}`
  const text = await requestText(endpoint, {
    headers: {
      Accept: 'application/json',
      'User-Agent': UA,
      Referer: target.canonical,
    },
    timeout,
  })
  const data = JSON.parse(text)
  const username = data.author_name || null
  const usernameFromUrl =
    typeof data.author_url === 'string'
      ? /\/([A-Za-z0-9_.]+)\/?$/.exec(data.author_url)?.[1] || null
      : null
  const image = validUrl(data.thumbnail_url)
    ? [
        {
          url: data.thumbnail_url,
          width: Number(data.thumbnail_width) || null,
          height: Number(data.thumbnail_height) || null,
        },
      ]
    : []
  return {
    pk: data.media_id ? String(data.media_id).split('_')[0] : null,
    shortcode: target.shortcode,
    media_type: null,
    product_type: null,
    type: null,
    is_video: null,
    username: username || usernameFromUrl,
    full_name: null,
    user_id: data.author_id ? String(data.author_id) : null,
    is_verified: null,
    is_private: null,
    profile_pic_url: null,
    caption: cleanText(data.title || ''),
    taken_at: null,
    like_count: null,
    comment_count: null,
    repost_count: null,
    share_count: null,
    play_count: null,
    view_count: null,
    coauthors: [],
    location: null,
    accessibility_caption: null,
    direct_media: image.map((item) => ({ type: 'image', ...item })),
    images: image,
    videos: [],
    audio_urls: [],
  }
}

async function fetchInstagramMetadata(target, options = {}) {
  const timeout = Number(options.timeout) || 30000
  const errors = []

  if (target.shortcode) {
    const candidates = [
      target.canonical,
      `https://www.instagram.com/p/${target.shortcode}/embed/captioned/`,
    ]
    for (const pageUrl of candidates) {
      try {
        const meta = await fetchMetaFromPage(pageUrl, target.shortcode, timeout)
        if (meta) return { meta, source: 'instagram-post-page' }
      } catch (err) {
        errors.push(err.message)
      }
    }
  }

  try {
    const meta = await fetchOEmbedMeta(target, timeout)
    if (meta.username || meta.caption || meta.images.length) {
      return { meta, source: 'instagram-oembed' }
    }
  } catch (err) {
    errors.push(err.message)
  }

  return { meta: null, source: 'none', errors }
}

function formatWib(unixSeconds) {
  if (!Number.isFinite(unixSeconds)) return null
  const date = new Date((unixSeconds + 7 * 3600) * 1000)
  const pad = (value) => String(value).padStart(2, '0')
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} WIB`
  )
}

function emptyFields() {
  return {
    pk: null,
    shortcode: null,
    media_type: null,
    product_type: null,
    type: null,
    is_video: null,
    username: null,
    full_name: null,
    user_id: null,
    is_verified: null,
    is_private: null,
    profile_pic_url: null,
    caption: '',
    taken_at: null,
    like_count: null,
    comment_count: null,
    repost_count: null,
    share_count: null,
    play_count: null,
    view_count: null,
    coauthors: [],
    location: null,
    accessibility_caption: null,
    direct_media: [],
    images: [],
    videos: [],
    audio_urls: [],
  }
}

export async function scrapeInstagram(input, options = {}) {
  const extracted = extractInstagramUrl(input) || input
  let target
  try {
    target = parseTarget(extracted)
  } catch {
    throw new Error(
      'URL Instagram tidak valid. Contoh: https://www.instagram.com/reel/xxxx/ atau https://www.instagram.com/p/xxxx/'
    )
  }
  if (target.kind === 'unknown') {
    throw new Error(
      'URL Instagram tidak valid. Gunakan link post/reel/tv/stories Instagram.'
    )
  }

  const [mediaResult, metaResult] = await Promise.allSettled([
    scrapeSnapMedia(target.url),
    fetchInstagramMetadata(target, options),
  ])

  const warnings = []
  let snapMedia = []
  let mediaSource = 'snapinsta.to'
  if (mediaResult.status === 'fulfilled') {
    snapMedia = mediaResult.value
  } else {
    warnings.push(`SnapInsta: ${mediaResult.reason?.message || mediaResult.reason}`)
  }

  const metaInfo =
    metaResult.status === 'fulfilled'
      ? metaResult.value
      : { meta: null, source: 'none', errors: [String(metaResult.reason?.message || metaResult.reason)] }
  const meta = { ...emptyFields(), ...(metaInfo.meta || {}) }

  if (options.manualMeta && typeof options.manualMeta === 'object') {
    Object.assign(meta, options.manualMeta)
  }

  let media = snapMedia
  if (!media.length) {
    const fallbackMedia = (meta.direct_media || []).map((item) => ({
      type: item.type === 'video' ? 'video' : 'image',
      url: item.url,
      original: item.url,
      filename: '',
    }))
    if (fallbackMedia.length) {
      media = fallbackMedia
      mediaSource = 'instagram-cdn'
    }
  }

  const audioUrls = [...meta.audio_urls]
  for (const item of media) {
    if (item.type === 'audio' && item.url && !audioUrls.includes(item.url)) {
      audioUrls.push(item.url)
    }
  }

  if (!media.length && !meta.username && !meta.caption) {
    throw new Error(
      `Gagal mengambil data Instagram. ${warnings.join(' | ') || 'Data tidak ditemukan.'}`.trim()
    )
  }

  const takenAt = meta.taken_at
  const type =
    meta.type ||
    (media.length
      ? media.every((item) => item.type === 'image')
        ? 'image'
        : media.every((item) => item.type === 'video')
          ? 'video'
          : media.some((item) => item.type === 'image') && media.some((item) => item.type === 'video')
            ? 'carousel'
            : media[0].type
      : null)

  return {
    ok: true,
    provider: 'snapinsta.to',
    url: target.url,
    kind: target.kind,
    shortcode: meta.shortcode || target.shortcode || null,
    pk: meta.pk,
    media_type: meta.media_type,
    product_type: meta.product_type,
    type,
    is_video:
      meta.is_video !== null
        ? meta.is_video
        : type === 'video'
          ? true
          : type === 'image'
            ? false
            : null,
    media_count:
      (meta.direct_media && meta.direct_media.length) ||
      media.filter((item) => item.type !== 'audio').length ||
      null,
    username: meta.username || target.username || null,
    full_name: meta.full_name,
    user_id: meta.user_id,
    is_verified: meta.is_verified,
    is_private: meta.is_private,
    profile_pic_url: meta.profile_pic_url,
    caption: meta.caption || '',
    taken_at: takenAt,
    posted_at: takenAt !== null ? new Date(takenAt * 1000).toISOString() : null,
    posted_at_wib: takenAt !== null ? formatWib(takenAt) : null,
    like_count: meta.like_count,
    comment_count: meta.comment_count,
    repost_count: meta.repost_count,
    share_count: meta.share_count,
    play_count: meta.play_count,
    view_count: meta.view_count,
    coauthors: meta.coauthors || [],
    location: meta.location,
    accessibility_caption: meta.accessibility_caption,
    media,
    direct_media: meta.direct_media || [],
    images: meta.images || [],
    videos: meta.videos || [],
    audio_urls: audioUrls,
    source: {
      media: mediaSource,
      metadata: metaInfo.source || 'none',
    },
    warnings,
  }
}

export async function downloadMedia(items, options = {}) {
  const outDir = options.outDir || '.'
  const referer = options.referer || `${SNAPINSTA_HOST}/`
  const timeout = Number(options.timeout) || 120000
  fs.mkdirSync(outDir, { recursive: true })
  const saved = []
  let index = 0
  for (const rawItem of items || []) {
    const item = typeof rawItem === 'string' ? { url: rawItem, type: 'media' } : rawItem
    if (!item || !validUrl(item.url)) continue
    if (options.types && !options.types.includes(item.type)) continue
    index += 1
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    try {
      const res = await fetch(item.url, {
        headers: {
          'User-Agent': UA,
          Referer: referer,
          Origin: SNAPINSTA_HOST,
          Accept: '*/*',
        },
        signal: controller.signal,
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const buffer = Buffer.from(await res.arrayBuffer())
      if (!buffer.length) throw new Error('File kosong')
      let filename = item.filename ? path.basename(item.filename) : ''
      if (!filename) {
        const ext =
          item.type === 'video' ? 'mp4' : item.type === 'audio' ? 'mp3' : 'jpg'
        filename = `snapinsta_${index}.${ext}`
      }
      if (!path.extname(filename)) {
        const ext =
          item.type === 'video' ? '.mp4' : item.type === 'audio' ? '.mp3' : '.jpg'
        filename += ext
      }
      const target = path.join(outDir, filename)
      fs.writeFileSync(target, buffer)
      saved.push({ type: item.type || null, path: target, bytes: buffer.length, url: item.url })
    } catch (err) {
      saved.push({ type: item.type || null, path: null, error: err.message, url: item.url })
    } finally {
      clearTimeout(timer)
    }
  }
  return saved
}

async function fetchMediaBuffer(url, options = {}) {
  const timeout = Number(options.timeout) || 120000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Referer: options.referer || `${SNAPINSTA_HOST}/`,
        Origin: SNAPINSTA_HOST,
        Accept: '*/*',
      },
      signal: controller.signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const buffer = Buffer.from(await res.arrayBuffer())
    if (!buffer.length) throw new Error('File kosong')
    return buffer
  } finally {
    clearTimeout(timer)
  }
}

function encodeMp3FromBuffer(inputBuffer, outputPath, options = {}) {
  const bitrate = options.bitrate || '192k'
  const ffmpegPath = options.ffmpegPath || process.env.FFMPEG_PATH || 'ffmpeg'
  const timeout = Number(options.timeout) || 300000
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true })
    const args = [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      'pipe:0',
      '-vn',
      '-map',
      '0:a:0?',
      '-acodec',
      'libmp3lame',
      '-b:a',
      bitrate,
      outputPath,
    ]
    const child = spawn(ffmpegPath, args, { stdio: ['pipe', 'ignore', 'pipe'] })
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      reject(new Error('ffmpeg timeout'))
    }, timeout)
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(new Error(`ffmpeg gagal dijalankan: ${err.message}`))
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
      if (stderr.length > 4000) stderr = stderr.slice(-4000)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error(`ffmpeg exit ${code}${stderr ? `: ${stderr.trim()}` : ''}`))
        return
      }
      try {
        const stat = fs.statSync(outputPath)
        if (stat.size < 1000) {
          reject(new Error('Hasil MP3 kosong/tidak valid'))
          return
        }
        resolve({ path: outputPath, bytes: stat.size })
      } catch (err) {
        reject(err)
      }
    })
    child.stdin.on('error', () => {})
    child.stdin.end(inputBuffer)
  })
}

export async function downloadMp3(source, options = {}) {
  const outDir = options.outDir || '.'
  const timeout = Number(options.timeout) || 120000
  const referer = options.referer || `${SNAPINSTA_HOST}/`
  fs.mkdirSync(outDir, { recursive: true })
  const result = source && typeof source === 'object' && !Array.isArray(source) ? source : {}
  const mediaList = Array.isArray(source)
    ? source
    : Array.isArray(result.media)
      ? result.media
      : []
  const directList = Array.isArray(result.direct_media) ? result.direct_media : []
  const audioItems = []
  const seenAudio = new Set()
  const mediaAudio = mediaList.filter((item) => item && item.type === 'audio')
  const audioCandidates = mediaAudio.length
    ? mediaAudio
    : Array.isArray(result.audio_urls)
      ? result.audio_urls.map((url) => ({ type: 'audio', url }))
      : []
  for (const item of audioCandidates) {
    if (!item || item.type !== 'audio' || !validUrl(item.url) || seenAudio.has(item.url)) continue
    seenAudio.add(item.url)
    audioItems.push(item)
  }
  const videoItems = []
  const seenVideo = new Set()
  const videoCandidates = mediaList.some((item) => item && item.type === 'video')
    ? mediaList
    : directList
  for (const item of videoCandidates) {
    if (!item || item.type !== 'video' || !validUrl(item.url) || seenVideo.has(item.url)) continue
    seenVideo.add(item.url)
    videoItems.push(item)
  }

  const baseName = String(result.shortcode || 'instagram').replace(/[^A-Za-z0-9_-]/g, '')
  const saved = []
  let index = 0
  for (const item of audioItems) {
    index += 1
    const outputPath = path.join(outDir, `${baseName}_audio_${index}.mp3`)
    try {
      const buffer = await fetchMediaBuffer(item.url, { timeout, referer })
      const encoded = await encodeMp3FromBuffer(buffer, outputPath, options)
      saved.push({ type: 'audio', source: 'audio-item', path: encoded.path, bytes: encoded.bytes, url: item.url })
    } catch (err) {
      saved.push({ type: 'audio', source: 'audio-item', path: null, error: err.message, url: item.url })
    }
  }
  for (const item of videoItems) {
    index += 1
    const outputPath = path.join(outDir, `${baseName}_audio_${index}.mp3`)
    try {
      const buffer = await fetchMediaBuffer(item.url, { timeout, referer })
      const encoded = await encodeMp3FromBuffer(buffer, outputPath, options)
      saved.push({ type: 'audio', source: 'video', path: encoded.path, bytes: encoded.bytes, url: item.url })
    } catch (err) {
      saved.push({ type: 'audio', source: 'video', path: null, error: err.message, url: item.url })
    }
  }
  return saved
}

function parseCliArgs(argv) {
  const opts = {
    url: null,
    download: false,
    mp3: false,
    out: '.',
    timeout: 30000,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === '--download' || arg === '-d') {
      opts.download = true
    } else if (arg === '--mp3') {
      opts.mp3 = true
    } else if (arg === '--out' || arg === '-o') {
      opts.out = argv[i + 1] || opts.out
      i += 1
    } else if (arg.startsWith('--out=')) {
      opts.out = arg.slice(6)
    } else if (arg === '--timeout') {
      opts.timeout = Number(argv[i + 1]) || opts.timeout
      i += 1
    } else if (arg.startsWith('--timeout=')) {
      opts.timeout = Number(arg.slice(10)) || opts.timeout
    } else if (!opts.url) {
      opts.url = arg
    }
  }
  return opts
}

function usage() {
  return {
    usage:
      'node snapinsta.js <url-instagram> [--download] [--mp3] [--out DIR] [--timeout MS]',
    example: 'node snapinsta.js https://www.instagram.com/reel/DKPtUL_S9Nh/',
    options: {
      '--download': 'unduh semua media ke folder --out',
      '--mp3': 'ekstrak audio video jadi MP3 (butuh ffmpeg) ke folder --out',
      '--out DIR': 'folder tujuan download (default: .)',
      '--timeout MS': 'timeout request dalam ms (default: 30000)',
    },
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.help || !opts.url) {
    console.log(JSON.stringify(usage(), null, 2))
    return
  }
  const result = await scrapeInstagram(opts.url, { timeout: opts.timeout })
  if (opts.download) {
    const items = result.media.length
      ? result.media
      : result.direct_media.map((item) => ({
          type: item.type,
          url: item.url,
          filename: '',
        }))
    result.downloaded = await downloadMedia(items, {
      outDir: opts.out,
      timeout: opts.timeout,
    })
  }
  if (opts.mp3) {
    result.mp3 = await downloadMp3(result, {
      outDir: opts.out,
      timeout: opts.timeout,
    })
  }
  console.log(JSON.stringify(result, null, 2))
}

let invokedDirectly = false
try {
  invokedDirectly =
    Boolean(process.argv[1]) &&
    fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url))
} catch {
  invokedDirectly = false
}

if (invokedDirectly) {
  main().catch((err) => {
    console.error(JSON.stringify({ error: err && err.message ? err.message : String(err) }, null, 2))
    process.exit(1)
  })
}
