import crypto from "node:crypto"
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { spawn } from "node:child_process"

// Versión del agente: llega en cada latido y se ve en el Dashboard (C3). Súbela al cambiar el agente.
const AGENT_VERSION = "1.12.0"
const LOG_MAX_BYTES = 5 * 1024 * 1024
const UPLOAD_CONCURRENCY = 3
const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000

const PRODUCT_OUTPUTS = {
  vertical_wall_art: {
    finalFiles: ["2x3.jpg", "3x4.jpg", "4x5.jpg", "11x14.jpg", "5x7ISO.jpg"],
  },
  horizontal_wall_art: {
    finalFiles: ["3x2.jpg", "4x3.jpg", "5x4.jpg", "14x11.jpg", "7x5ISO.jpg"],
  },
  nursery_wall_art: {
    finalFiles: ["2x3.jpg", "3x4.jpg", "4x5.jpg", "11x14.jpg", "5x7ISO.jpg"],
  },
  frame_tv_art: {
    finalFiles: ["FrameTVArt.jpg", "Quick Setup Guide.pdf"],
  },
  png_designs: {
    finalFiles: ["Design.png"],
  },
  // Sets de 3 diseños: un ZIP por diseño (5 tamaños) + su miniatura para el PDF.
  // Fuentes A, B, C (source:primary, source:b, source:c); 13 = imagen fija «qué recibes».
  nursery_bundle: {
    finalFiles: [
      "Nursery-Print-1.zip", "Nursery-Print-2.zip", "Nursery-Print-3.zip",
      "preview-1.jpg", "preview-2.jpg", "preview-3.jpg",
    ],
    listingSlots: [1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
    sourceSlots: ["source:primary", "source:b", "source:c"],
  },
}

// 12 = Artwork Preview (vista previa plana del entregable).
const REQUIRED_LISTING_SLOTS = [1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
const SINGLE_SOURCE_SLOTS = ["source:primary"]

function sourceSlotsFor(productType) {
  return PRODUCT_OUTPUTS[productType]?.sourceSlots || SINGLE_SOURCE_SLOTS
}

// "source:primary" → A, "source:b" → B... (nombre del archivo local y ?slot= de la descarga).
function sourceSlotLetter(slotKey) {
  return slotKey === "source:primary" ? "a" : slotKey.replace(/^source:/, "")
}
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp"])
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".m4v"])
const MIME_TYPES = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
}

function parseArguments() {
  const index = process.argv.indexOf("--config")
  if (index < 0 || !process.argv[index + 1]) {
    throw new Error("Usage: node agent.mjs --config C:\\AutolistyAgent\\config.json")
  }
  return path.resolve(process.argv[index + 1])
}

async function readConfiguration(configPath) {
  // Windows PowerShell guarda UTF-8 con BOM; JSON.parse no lo acepta.
  const config = JSON.parse((await fsp.readFile(configPath, "utf8")).replace(/^\uFEFF/, ""))
  const required = ["serverUrl", "agentId", "agentName", "tokenFile", "autobuildyExecutable", "spoolRoot"]
  for (const key of required) {
    if (!String(config[key] || "").trim()) throw new Error(`Missing agent configuration: ${key}`)
  }
  config.serverUrl = String(config.serverUrl).replace(/\/+$/, "")
  config.pollIntervalSeconds = Math.max(10, Number(config.pollIntervalSeconds) || 30)
  config.heartbeatIntervalSeconds = Math.max(30, Number(config.heartbeatIntervalSeconds) || 60)
  // 0 = no apagar nunca. N = apagar Windows N minutos después de terminar la cola.
  config.shutdownWhenIdleMinutes = Math.max(0, Number(config.shutdownWhenIdleMinutes) || 0)
  // Si en esta sesión no hubo nada que producir: apagar tras N minutos encendido (0 = no).
  // Por defecto el doble del anterior, para que el PC se apague siempre.
  config.shutdownWhenNoWorkMinutes = config.shutdownWhenNoWorkMinutes === undefined
    ? config.shutdownWhenIdleMinutes * 2
    : Math.max(0, Number(config.shutdownWhenNoWorkMinutes) || 0)
  // Tiempo máximo de Autobuildy por listing: si Photoshop se cuelga, se corta y
  // el listing queda en "necesita atención" en lugar de bloquear Automaty.
  config.jobTimeoutMinutes = Math.max(10, Number(config.jobTimeoutMinutes) || 90)
  config.token = (await fsp.readFile(path.resolve(config.tokenFile), "utf8")).trim()
  if (config.token.length < 32) throw new Error("The machine token is missing or invalid.")
  return config
}

function createLogger(logPath) {
  return async (message, metadata = null) => {
    const suffix = metadata ? ` ${JSON.stringify(metadata)}` : ""
    const line = `${new Date().toISOString()} ${message}${suffix}`
    process.stdout.write(`${line}\n`)
    // Rotación (C3): al pasar de 5 MB, agent.log pasa a agent.log.1 (se guarda solo uno anterior).
    const size = await fsp.stat(logPath).then((stat) => stat.size).catch(() => 0)
    if (size > LOG_MAX_BYTES) await fsp.rename(logPath, `${logPath}.1`).catch(() => {})
    await fsp.appendFile(logPath, `${line}\r\n`, "utf8").catch(() => {})
  }
}

async function writeJsonAtomic(targetPath, value) {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true })
  const temporaryPath = `${targetPath}.${process.pid}.tmp`
  await fsp.writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8")
  await fsp.rename(temporaryPath, targetPath)
}

async function pathExists(targetPath) {
  try {
    await fsp.access(targetPath)
    return true
  } catch {
    return false
  }
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function sha256File(filePath) {
  const hash = crypto.createHash("sha256")
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath)
    stream.on("data", (chunk) => hash.update(chunk))
    stream.on("error", reject)
    stream.on("end", resolve)
  })
  return hash.digest("hex")
}

// Errores de red o del servidor (5xx): se reintenta en el siguiente ciclo sin
// marcar el listing como fallido. El resto son fallos reales de producción.
class TransientApiError extends Error {}

function createApi(config) {
  async function request(endpoint, options = {}) {
    let response
    // Las descargas de diseños grandes (entregable de 8400 px o más) pueden tardar más de 2 minutos.
    const { timeoutMs = 120_000, ...fetchOptions } = options
    try {
      response = await fetch(`${config.serverUrl}${endpoint}`, {
      ...fetchOptions,
      headers: {
        authorization: `Bearer ${config.token}`,
        "x-autolisty-agent-id": config.agentId,
        ...(options.body && typeof options.body === "string" ? { "content-type": "application/json" } : {}),
        ...(options.headers || {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
    } catch (error) {
      throw new TransientApiError(`Autolisty unreachable: ${error instanceof Error ? error.message : String(error)}`)
    }
    const contentType = response.headers.get("content-type") || ""
    const body = contentType.includes("application/json") ? await response.json() : await response.arrayBuffer()
    if (!response.ok) {
      const message = body && typeof body === "object" && "error" in body
        ? String(body.error)
        : `Autolisty request failed with HTTP ${response.status}.`
      throw response.status >= 500 ? new TransientApiError(message) : new Error(message)
    }
    return { body, headers: response.headers }
  }

  return {
    // event: "started" | "shutdown" (avisos al propietario); null en el latido normal.
    heartbeat: (event = null, summary = null) => request("/api/automation/agent/heartbeat", {
      method: "POST",
      body: JSON.stringify({
        name: config.agentName,
        capabilities: { autobuildy: true, photoshop: "2026", upscayl: true, version: AGENT_VERSION },
        ...(event ? { event, summary } : {}),
      }),
    }).then((result) => result.body),
    sync: (cleanedJobIds) => request("/api/automation/agent/sync", {
      method: "POST",
      body: JSON.stringify({
        name: config.agentName,
        capabilities: { autobuildy: true, photoshop: "2026", upscayl: true, localQueue: true, version: AGENT_VERSION },
        cleanedJobIds,
      }),
    }).then((result) => result.body),
    claim: () => request("/api/automation/agent/claim", {
      method: "POST",
      body: JSON.stringify({
        name: config.agentName,
        capabilities: { autobuildy: true, photoshop: "2026", upscayl: true, version: AGENT_VERSION },
      }),
    }).then((result) => result.body),
    status: (jobId, status, message, error = "") => request(
      `/api/automation/agent/jobs/${encodeURIComponent(jobId)}/status`,
      { method: "PATCH", body: JSON.stringify({ status, message, error }) }
    ).then((result) => result.body),
    downloadSource: (jobId, slot = "a") => request(
      `/api/automation/agent/jobs/${encodeURIComponent(jobId)}/source${slot === "a" ? "" : `?slot=${encodeURIComponent(slot)}`}`,
      { timeoutMs: UPLOAD_TIMEOUT_MS }
    ),
    presign: (jobId, file) => request(
      `/api/automation/agent/jobs/${encodeURIComponent(jobId)}/files/presign`,
      { method: "POST", body: JSON.stringify(file) }
    ).then((result) => result.body),
    confirm: (jobId, slotKey) => request(
      `/api/automation/agent/jobs/${encodeURIComponent(jobId)}/files/confirm`,
      { method: "POST", body: JSON.stringify({ slotKey }) }
    ).then((result) => result.body),
    // Catálogo de mockups PNG (colores de camiseta que se eligen al aprobar).
    pngCatalog: (catalog) => request("/api/automation/agent/png-catalog", {
      method: "POST",
      body: JSON.stringify(catalog),
    }).then((result) => result.body),
    pngCatalogThumbs: (thumbs) => request("/api/automation/agent/png-catalog/thumbs", {
      method: "POST",
      body: JSON.stringify({ thumbs }),
    }).then((result) => result.body),
    // Regeneración de medios de un listing ya terminado.
    refreshStatus: (refreshId, status, message = null, error = null) => request(
      `/api/automation/agent/refresh/${encodeURIComponent(refreshId)}/status`,
      { method: "POST", body: JSON.stringify({ status, message, error }) }
    ).then((result) => result.body),
    downloadRefreshSource: (refreshId) => request(
      `/api/automation/agent/refresh/${encodeURIComponent(refreshId)}/source`,
      { timeoutMs: UPLOAD_TIMEOUT_MS }
    ),
    refreshPresign: (refreshId, file) => request(
      `/api/automation/agent/refresh/${encodeURIComponent(refreshId)}/files/presign`,
      { method: "POST", body: JSON.stringify(file) }
    ).then((result) => result.body),
    refreshConfirm: (refreshId, slotKey) => request(
      `/api/automation/agent/refresh/${encodeURIComponent(refreshId)}/files/confirm`,
      { method: "POST", body: JSON.stringify({ slotKey }) }
    ).then((result) => result.body),
  }
}

async function runProcess(executablePath, args, log, timeoutMinutes) {
  await log("Launching Autobuildy automation mode.")
  return new Promise((resolve, reject) => {
    const child = spawn(executablePath, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stderrTail = ""
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      void log("Autobuildy timed out; killing it and Photoshop.", { minutes: timeoutMinutes })
      // Mata el árbol de procesos de Autobuildy y Photoshop (puede estar colgado fuera del árbol).
      spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }).on("error", () => {})
      spawn("taskkill.exe", ["/IM", "Photoshop.exe", "/F"], { windowsHide: true }).on("error", () => {})
    }, timeoutMinutes * 60_000)
    child.stdout.on("data", (chunk) => void log("Autobuildy", { output: String(chunk).trim().slice(0, 1000) }))
    child.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + String(chunk)).slice(-4000)
      void log("Autobuildy warning", { output: String(chunk).trim().slice(0, 1000) })
    })
    child.on("error", reject)
    child.on("close", (code) => {
      clearTimeout(timer)
      if (timedOut) {
        return reject(new Error(`Autobuildy superó el tiempo máximo (${timeoutMinutes} min) y se detuvo; revisa Photoshop en Automaty.`))
      }
      if (code === 0) return resolve()
      // La primera línea del error de Autobuildy (sin la pila) llega a Autolisty.
      const reason = stderrTail.split(/\r?\n/).map((line) => line.trim())
        .find((line) => line && !/^at\s/.test(line))
      reject(new Error(`Autobuildy exited with code ${code}${reason ? `: ${reason.slice(0, 400)}` : "."}`))
    })
  })
}

async function findSlotFile(listingPath, slot) {
  const entries = await fsp.readdir(listingPath, { withFileTypes: true })
  const match = entries.find((entry) => {
    if (!entry.isFile() || path.parse(entry.name).name !== String(slot)) return false
    const extension = path.extname(entry.name).toLowerCase()
    return slot === 2 ? VIDEO_EXTENSIONS.has(extension) : IMAGE_EXTENSIONS.has(extension)
  })
  return match ? match.name : null
}

async function collectAndValidateOutputs(productType, listingPath) {
  const contract = PRODUCT_OUTPUTS[productType]
  if (!contract) throw new Error(`Unsupported local product type: ${productType}`)
  const outputs = []
  const missing = []
  for (const slot of contract.listingSlots || REQUIRED_LISTING_SLOTS) {
    const filename = await findSlotFile(listingPath, slot)
    if (!filename) missing.push(`listing:${slot}`)
    else outputs.push(filename)
  }
  const video = await findSlotFile(listingPath, 2)
  if (video) outputs.push(video)
  for (let index = 1; index <= 3; index += 1) {
    const relativePath = `Pines/pin-${index}.jpg`
    if (!(await pathExists(path.join(listingPath, ...relativePath.split("/"))))) missing.push(`pinterest:${index}`)
    else outputs.push(relativePath)
  }
  for (const filename of contract.finalFiles) {
    const relativePath = `Diseños Finales/${filename}`
    if (!(await pathExists(path.join(listingPath, ...relativePath.split("/"))))) missing.push(`deliverable:${filename}`)
    else outputs.push(relativePath)
  }
  if (missing.length > 0) throw new Error(`Autobuildy output is incomplete. Missing: ${missing.join(", ")}.`)

  const files = []
  for (const relativePath of outputs) {
    const filePath = path.join(listingPath, ...relativePath.split("/"))
    const stat = await fsp.stat(filePath)
    files.push({
      relativePath,
      filePath,
      byteSize: stat.size,
      sha256: await sha256File(filePath),
      contentType: MIME_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream",
    })
  }
  return files
}

async function uploadFile(api, jobId, file, log) {
  const authorization = await api.presign(jobId, {
    relativePath: file.relativePath,
    byteSize: file.byteSize,
    sha256: file.sha256,
    contentType: file.contentType,
  })
  // Cuerpo en memoria: con un stream, fetch sube en "chunked" sin Content-Length
  // y R2 rechaza la URL firmada. content-length lo pone fetch a partir del Buffer.
  const body = await fsp.readFile(file.filePath)
  if (body.length !== file.byteSize) throw new Error(`${file.relativePath} changed while uploading.`)
  const headers = Object.fromEntries(
    Object.entries(authorization.headers || {}).filter(([name]) => name.toLowerCase() !== "content-length")
  )
  const response = await fetch(authorization.uploadUrl, {
    method: "PUT",
    headers,
    body,
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  }).catch((error) => {
    if (error?.name === "TimeoutError") throw new Error(`R2 upload timed out for ${file.relativePath}.`)
    throw error
  })
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).match(/<Code>([^<]+)<\/Code>/)?.[1]
    throw new Error(`R2 upload failed for ${file.relativePath}: HTTP ${response.status}${detail ? ` (${detail})` : ""}.`)
  }
  await api.confirm(jobId, authorization.slotKey)
  await log("Verified output in R2.", { relativePath: file.relativePath })
}

function assertListingPath(listingPath, productCode) {
  const resolved = path.resolve(listingPath)
  if (!/^LBCreaStudio-[A-Z0-9]{6}$/.test(productCode) || path.basename(resolved) !== productCode) {
    throw new Error(`Autobuildy returned a listing folder that does not match ${productCode}.`)
  }
  return resolved
}

async function processJob(config, api, claimedJob, statePath, log) {
  const job = claimedJob
  const jobRoot = path.join(config.spoolRoot, "jobs", job.productCode)
  const localSources = localSourcePathsFor(config, job)
  const requestPath = path.join(jobRoot, "autobuildy-request.json")
  const resultPath = path.join(jobRoot, "autobuildy-result.json")
  await fsp.mkdir(jobRoot, { recursive: true })
  const buildRequired = job.status === "LOCAL_CLAIMED" || job.status === "LOCAL_BUILDING"
  if (buildRequired) {
    await writeJsonAtomic(statePath, { jobId: job.id, productCode: job.productCode, phase: "DOWNLOADING" })
    await ensureSourceDownloaded(config, api, job)

    await api.status(job.id, "LOCAL_BUILDING", "Source verified. Autobuildy production started.")
    await writeJsonAtomic(requestPath, {
      version: 1,
      jobId: job.id,
      productCode: job.productCode,
      productType: job.productType,
      // Individuales: sourcePath. Sets: sourcePaths en orden A, B, C + opciones del set.
      ...(localSources.length > 1
        ? { sourcePaths: localSources.map((item) => item.localSourcePath), bundle: job.bundle || { sharedBackground: null } }
        : { sourcePath: localSources[0].localSourcePath }),
      // PNG: colores de camiseta elegidos al aprobar en Autolisty.
      ...(job.pngSelection ? { pngSelection: job.pngSelection } : {}),
      listingNumber: 1,
      resultPath,
    })
    await writeJsonAtomic(statePath, { jobId: job.id, productCode: job.productCode, phase: "BUILDING", requestPath, resultPath })
    await runProcess(config.autobuildyExecutable, ["--automation-request", requestPath], log, config.jobTimeoutMinutes)
  } else if (!(await pathExists(resultPath))) {
    throw new Error(`Cannot resume ${job.status}: the Autobuildy checkpoint is missing.`)
  }

  const result = JSON.parse(await fsp.readFile(resultPath, "utf8"))
  if (!result.ok || !result.listingPath) throw new Error(result.error || "Autobuildy did not return a completed listing.")
  if (result.jobId !== job.id || result.productCode !== job.productCode || result.productType !== job.productType) {
    throw new Error("Autobuildy checkpoint does not belong to the claimed listing.")
  }
  const listingPath = assertListingPath(result.listingPath, job.productCode)
  await rememberListingFolder(config, job, listingPath)
  if (job.status !== "LOCAL_UPLOADING") {
    await api.status(job.id, "LOCAL_VALIDATING", "Autobuildy finished. Validating listing contract.")
  }
  const files = await collectAndValidateOutputs(job.productType, listingPath)
  await writeJsonAtomic(statePath, { jobId: job.id, productCode: job.productCode, phase: "UPLOADING", listingPath })
  if (job.status !== "LOCAL_UPLOADING") {
    await api.status(job.id, "LOCAL_UPLOADING", `${files.length} validated files are ready for R2.`)
  }
  // 3 subidas a la vez (C3); si una falla, el trabajo falla y se reintenta lo que falte.
  const pending = [...files]
  const workers = Array.from({ length: Math.min(UPLOAD_CONCURRENCY, pending.length) }, async () => {
    while (pending.length) {
      const file = pending.shift()
      if (file) await uploadFile(api, job.id, file, log)
    }
  })
  await Promise.all(workers)
  await api.status(job.id, "LOCAL_COMPLETE", "All local outputs were verified in R2.")

  await fsp.rm(jobRoot, { recursive: true, force: true })
  await fsp.rm(statePath, { force: true })
  await log("Local production completed and temporary workspace released.", { productCode: job.productCode })
}

// Regenerar mockups/vídeo de un listing ya terminado: se vuelve a producir desde el
// diseño final (descargado de R2) y se suben solo los medios del listing pedidos.
async function processRefresh(config, api, refresh, log) {
  const jobRoot = path.join(config.spoolRoot, "refresh", refresh.productCode)
  await fsp.rm(jobRoot, { recursive: true, force: true })
  await fsp.mkdir(jobRoot, { recursive: true })
  await log("Media refresh started.", { productCode: refresh.productCode, slots: refresh.slots })
  if (refresh.status !== "LOCAL_BUILDING") await api.refreshStatus(refresh.id, "LOCAL_BUILDING", "Restarting the media refresh.")

  const download = await api.downloadRefreshSource(refresh.id)
  const filename = download.headers.get("x-source-filename") || "Source.jpg"
  const sourcePath = path.join(jobRoot, `Source${path.extname(filename).toLowerCase() || ".jpg"}`)
  await fsp.writeFile(sourcePath, Buffer.from(download.body))
  const expectedSha = download.headers.get("x-source-sha256")
  if (expectedSha && await sha256File(sourcePath) !== expectedSha) throw new Error("Downloaded final design checksum does not match.")

  const requestPath = path.join(jobRoot, "autobuildy-request.json")
  const resultPath = path.join(jobRoot, "autobuildy-result.json")
  await writeJsonAtomic(requestPath, {
    version: 1,
    jobId: `refresh-${refresh.id}`,
    productCode: refresh.productCode,
    productType: refresh.productType,
    sourcePath,
    listingNumber: 1,
    resultPath,
    // La carpeta del listing puede seguir en este PC: se rehace desde cero.
    replaceExisting: true,
    // Solo medios: la fuente ya es la imagen final u original, sin pasar por Upscayl.
    mediaOnly: true,
  })
  await runProcess(config.autobuildyExecutable, ["--automation-request", requestPath], log, config.jobTimeoutMinutes)
  const result = JSON.parse(await fsp.readFile(resultPath, "utf8"))
  if (!result.ok || !result.listingPath) throw new Error(result.error || "Autobuildy did not return a completed listing.")
  const listingPath = assertListingPath(result.listingPath, refresh.productCode)

  const files = []
  for (const slot of refresh.slots) {
    const filename = await findSlotFile(listingPath, slot)
    if (!filename) {
      if (slot === 2) {
        await log("Media refresh without video (Autobuildy produced none).", { productCode: refresh.productCode })
        continue
      }
      throw new Error(`Refreshed listing is missing media ${slot}.`)
    }
    const filePath = path.join(listingPath, filename)
    const stat = await fsp.stat(filePath)
    files.push({
      relativePath: filename,
      filePath,
      byteSize: stat.size,
      sha256: await sha256File(filePath),
      contentType: MIME_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream",
    })
  }
  await api.refreshStatus(refresh.id, "LOCAL_UPLOADING", `${files.length} refreshed files ready for R2.`)
  const uploadApi = {
    presign: (_id, file) => api.refreshPresign(refresh.id, file),
    confirm: (_id, slotKey) => api.refreshConfirm(refresh.id, slotKey),
  }
  for (const file of files) await uploadFile(uploadApi, refresh.id, file, log)
  await api.refreshStatus(refresh.id, "UPLOADED", `${files.length} refreshed files verified in R2.`)
  await fsp.rm(jobRoot, { recursive: true, force: true })
  await log("Media refresh uploaded.", { productCode: refresh.productCode, files: files.length })
}

// Fuentes del trabajo y su ruta local: Source.<ext> (individuales) o Source-A/B/C.<ext> (sets).
function localSourcePathsFor(config, job) {
  const slots = sourceSlotsFor(job.productType)
  return slots.map((slotKey) => {
    const sourceFile = job.files.find((file) => file.slotKey === slotKey)
    if (!sourceFile?.sha256 || !sourceFile.relativePath) throw new Error(`The assigned source metadata is incomplete (${slotKey}).`)
    const extension = (path.extname(sourceFile.relativePath) || ".bin").toLowerCase()
    const name = slots.length > 1 ? `Source-${sourceSlotLetter(slotKey).toUpperCase()}${extension}` : `Source${extension}`
    return {
      slotKey,
      sourceFile,
      localSourcePath: path.join(config.spoolRoot, "jobs", job.productCode, name),
    }
  })
}

// Descarga (una vez) cada fuente de un diseño de la cola local y verifica su SHA-256.
async function ensureSourceDownloaded(config, api, job) {
  const downloaded = []
  for (const { slotKey, sourceFile, localSourcePath } of localSourcePathsFor(config, job)) {
    downloaded.push(localSourcePath)
    if (await pathExists(localSourcePath) && await sha256File(localSourcePath) === sourceFile.sha256) continue
    await fsp.mkdir(path.dirname(localSourcePath), { recursive: true })
    const download = await api.downloadSource(job.id, sourceSlotLetter(slotKey))
    const temporaryPath = `${localSourcePath}.download`
    await fsp.writeFile(temporaryPath, Buffer.from(download.body))
    if (await sha256File(temporaryPath) !== sourceFile.sha256) {
      await fsp.rm(temporaryPath, { force: true })
      throw new Error(`Downloaded source checksum does not match Autolisty (${slotKey}).`)
    }
    await fsp.rename(temporaryPath, localSourcePath)
  }
  return downloaded
}

// Carpetas finales de listings ya entregados: se conservan hasta que Autolisty
// confirme que el listing terminó todo el flujo (publicado y pines), y entonces se borran.
function listingsIndexPath(config) {
  return path.join(config.spoolRoot, "state", "listings.json")
}

async function readListingsIndex(config) {
  try {
    return JSON.parse(await fsp.readFile(listingsIndexPath(config), "utf8"))
  } catch {
    return {}
  }
}

async function rememberListingFolder(config, job, listingPath) {
  const index = await readListingsIndex(config)
  index[job.id] = { productCode: job.productCode, listingPath, recordedAt: new Date().toISOString() }
  await writeJsonAtomic(listingsIndexPath(config), index)
}

async function cleanupLocalListing(config, item, log) {
  if (!/^LBCreaStudio-[A-Z0-9]{6}$/.test(item.productCode)) throw new Error(`Invalid product code: ${item.productCode}`)
  const index = await readListingsIndex(config)
  const entry = index[item.id]
  if (entry?.listingPath) {
    const resolved = path.resolve(entry.listingPath)
    // Seguridad: solo se borra una carpeta cuyo nombre es exactamente el código del listing.
    if (path.basename(resolved) !== item.productCode || path.parse(resolved).root === resolved) {
      throw new Error(`Refusing to delete unexpected folder for ${item.productCode}: ${resolved}`)
    }
    await fsp.rm(resolved, { recursive: true, force: true })
  }
  await fsp.rm(path.join(config.spoolRoot, "jobs", item.productCode), { recursive: true, force: true })
  delete index[item.id]
  await writeJsonAtomic(listingsIndexPath(config), index)
  await log("Local listing folder removed.", { productCode: item.productCode, status: item.status })
}

/**
 * Sube a Autolisty el catálogo de la biblioteca de mockups PNG de este PC (grupos,
 * colores y miniaturas). Solo sube lo que cambió. Si falla, la producción sigue
 * igual (Autobuildy elige colores al azar para los PNG sin selección).
 */
async function syncPngCatalog(config, api, log) {
  const outputDir = path.join(config.spoolRoot, "png-catalog")
  try {
    await fsp.rm(outputDir, { recursive: true, force: true })
    await runProcess(config.autobuildyExecutable, ["--export-png-catalog", outputDir], log, 15)
    const catalog = JSON.parse(await fsp.readFile(path.join(outputDir, "catalog.json"), "utf8"))
    // Autolisty responde qué miniaturas le faltan (las ya subidas no se repiten).
    const missing = (await api.pngCatalog(catalog)).missing || []
    for (let index = 0; index < missing.length; index += 25) {
      const thumbs = await Promise.all(missing.slice(index, index + 25).map(async (sha) => ({
        sha,
        data: (await fsp.readFile(path.join(outputDir, "thumbs", `${sha}.jpg`))).toString("base64"),
      })))
      await api.pngCatalogThumbs(thumbs)
    }
    await log("PNG mockup catalog synced.", {
      groups: catalog.groups?.length || 0,
      uploadedThumbnails: missing.length,
    })
  } catch (error) {
    await log("PNG mockup catalog sync failed.", { error: error instanceof Error ? error.message : String(error) })
  }
}

function shutdownWindows(log, reason) {
  return new Promise((resolve) => {
    void log("Idle time reached. Shutting down Windows in 60 seconds.", { reason })
    const child = spawn("shutdown.exe", ["/s", "/t", "60", "/c", "Automaty: production finished"], { windowsHide: true })
    child.on("close", resolve)
    child.on("error", resolve)
  })
}

async function main() {
  const config = await readConfiguration(parseArguments())
  await fsp.mkdir(path.join(config.spoolRoot, "logs"), { recursive: true })
  await fsp.mkdir(path.join(config.spoolRoot, "state"), { recursive: true })
  await fsp.mkdir(path.join(config.spoolRoot, "jobs"), { recursive: true })
  const log = createLogger(path.join(config.spoolRoot, "logs", "agent.log"))
  const statePath = path.join(config.spoolRoot, "state", "current-job.json")
  const api = createApi(config)
  let pendingCleanupAcks = []
  let idleSince = Date.now()
  let workedThisSession = false
  const session = { produced: 0, needsAttention: 0 }
  // Mantenimiento: si existe este archivo, el agente no apaga el PC.
  const noShutdownPath = path.join(config.spoolRoot, "NO_SHUTDOWN")
  let noShutdownLogged = false
  // Modo manual (lo crea la ventana de inicio cuando vas a usar el PC): no produce ni apaga.
  const manualModePath = path.join(config.spoolRoot, "MANUAL_MODE")
  let manualMode = false

  const heartbeatTimer = setInterval(() => {
    void api.heartbeat().catch((error) => log("Heartbeat failed.", { error: error.message }))
  }, config.heartbeatIntervalSeconds * 1000)

  await log("Autolisty local agent started (local queue mode).", { agentId: config.agentId })
  await api.heartbeat("started").catch((error) => log("Start notice failed.", { error: error.message }))
  await syncPngCatalog(config, api, log)
  try {
    while (true) {
      let processed = false
      const manualNow = await pathExists(manualModePath)
      if (manualNow !== manualMode) {
        manualMode = manualNow
        idleSince = Date.now()
        await log(manualMode ? "Manual mode: no production and no shutdown." : "Back to automatic mode.")
        if (manualMode) await api.heartbeat("manual").catch((error) => log("Manual notice failed.", { error: error.message }))
      }
      if (manualMode) {
        await sleep(config.pollIntervalSeconds * 1000)
        continue
      }
      try {
        // 1) Sincronizar: confirmar limpiezas, recibir la cola local y las limpiezas pendientes.
        const sync = await api.sync(pendingCleanupAcks)
        pendingCleanupAcks = []
        if (sync.newlySynced) await log("New approved designs synced to the local queue.", { count: sync.newlySynced })

        for (const item of sync.cleanup || []) {
          try {
            await cleanupLocalListing(config, item, log)
            pendingCleanupAcks.push(item.id)
          } catch (error) {
            await log("Local cleanup failed.", { productCode: item.productCode, error: error instanceof Error ? error.message : String(error) })
          }
        }

        // 2) Descargar por adelantado las fuentes de toda la cola.
        for (const job of sync.queue || []) {
          if (job.status !== "LOCAL_CLAIMED") continue
          try {
            await ensureSourceDownloaded(config, api, job)
          } catch (error) {
            await log("Source prefetch failed; will retry.", { productCode: job.productCode, error: error instanceof Error ? error.message : String(error) })
          }
        }

        // 3) Producir el siguiente: el que esté en curso siempre continúa; uno nuevo solo con la producción activa.
        const next = (sync.queue || []).find((job) => job.status !== "LOCAL_CLAIMED") ||
          (sync.pipelineMode === "RUNNING" ? (sync.queue || [])[0] : null)
        if (next) {
          processed = true
          workedThisSession = true
          try {
            await processJob(config, api, next, statePath, log)
            session.produced += 1
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            if (error instanceof TransientApiError) {
              await log("Connection problem; the listing will resume from its checkpoint.", { productCode: next.productCode, error: message })
              processed = false
            } else {
              session.needsAttention += 1
              await log("Local production needs attention.", { productCode: next.productCode, error: message })
              await api.status(next.id, "NEEDS_ATTENTION", "Local production stopped safely.", message).catch(() => {})
            }
          }
        } else if (sync.refresh) {
          // 4) Sin listings que producir: regenerar medios de listings ya terminados.
          processed = true
          workedThisSession = true
          try {
            await processRefresh(config, api, sync.refresh, log)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            if (error instanceof TransientApiError) {
              await log("Connection problem during media refresh; it will restart.", { productCode: sync.refresh.productCode, error: message })
              processed = false
            } else {
              await log("Media refresh failed.", { productCode: sync.refresh.productCode, error: message })
              await api.refreshStatus(sync.refresh.id, "FAILED", "Media refresh stopped.", message).catch(() => {})
            }
          }
        }
      } catch (error) {
        await log("Queue sync failed.", { error: error instanceof Error ? error.message : String(error) })
      }

      if (processed) {
        idleSince = Date.now()
        continue
      }
      // Con trabajo: apagar shutdownWhenIdleMinutes después de terminar.
      // Sin trabajo en toda la sesión: apagar shutdownWhenNoWorkMinutes después de encender.
      const idleLimitMinutes = workedThisSession ? config.shutdownWhenIdleMinutes : config.shutdownWhenNoWorkMinutes
      if (
        idleLimitMinutes > 0 &&
        pendingCleanupAcks.length === 0 &&
        Date.now() - idleSince >= idleLimitMinutes * 60_000
      ) {
        if (await pathExists(noShutdownPath)) {
          if (!noShutdownLogged) await log("NO_SHUTDOWN file present; staying on.")
          noShutdownLogged = true
        } else {
          const reason = workedThisSession ? "idle_after_work" : "no_work"
          await api.heartbeat("shutdown", { ...session, reason })
            .catch((error) => log("Shutdown notice failed.", { error: error.message }))
          await shutdownWindows(log, reason)
          return
        }
      }
      await sleep(config.pollIntervalSeconds * 1000)
    }
  } finally {
    clearInterval(heartbeatTimer)
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`)
  process.exit(1)
})
