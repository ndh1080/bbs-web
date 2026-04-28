const fs = require('fs')
const path = require('path')
const net = require('net')
const http = require('http')
const { spawn } = require('child_process')
const { randomUUID } = require('crypto')
const iconv = require('iconv-lite')
const express = require('express')
const fileUpload = require('express-fileupload')
const { Server } = require('socket.io')
const { TelnetSocket } = require('telnet-stream')

const ECHO = 1
const TERMINAL_TYPE = 24
const WINDOW_SIZE = 31
const ACCEPTED_TELNET_OPTIONS = [ECHO, TERMINAL_TYPE, WINDOW_SIZE]

const ROOT_DIR = path.resolve(__dirname, '..')
const FRONTEND_BUILD_DIR = path.join(ROOT_DIR, 'frontend', 'build')

const BBS_ADDR = process.env.BBS_ADDR || 'bbs.olddos.kr'
const BBS_PORT = readPort('BBS_PORT', 9000)
const WEB_HOST = process.env.WEB_HOST || '0.0.0.0'
const WEB_PORT = readPort('WEB_PORT', 8080)
const ENABLE_FILE_TRANSFER = process.env.BBS_ENABLE_FILE_TRANSFER === '1'
const FILE_CACHE_DIR = path.resolve(
  process.env.BBS_FILE_CACHE_DIR || path.join(FRONTEND_BUILD_DIR, 'file-cache')
)
const MAX_UPLOAD_BYTES = readPositiveInt('BBS_MAX_UPLOAD_BYTES', 50 * 1024 * 1024)

fs.mkdirSync(FILE_CACHE_DIR, { recursive: true })

const app = express()

app.use(fileUpload({
  limits: { fileSize: MAX_UPLOAD_BYTES },
  abortOnLimit: true
}))
app.use('/file-cache', express.static(FILE_CACHE_DIR))
app.use(express.static(FRONTEND_BUILD_DIR))

const httpServer = http.createServer(app)
const io = new Server(httpServer, {
  cors: {
    origin: '*'
  }
})

app.get('/healthz', (req, res) => {
  res.json({
    ok: true,
    bbs: {
      addr: BBS_ADDR,
      port: BBS_PORT
    },
    fileTransfer: ENABLE_FILE_TRANSFER
  })
})

app.post('/upload', async (req, res) => {
  if (!ENABLE_FILE_TRANSFER) {
    res.status(403).send({
      result: false,
      error: 'file transfer is disabled'
    })
    return
  }

  const receivedFile = req.files && req.files.fileToUpload
  if (!receivedFile || Array.isArray(receivedFile)) {
    res.status(400).send({
      result: false,
      error: 'missing upload file'
    })
    return
  }

  const filename = sanitizeTransferFilename(receivedFile.name)
  if (!filename) {
    res.status(400).send({
      result: false,
      error: 'unsupported filename'
    })
    return
  }

  const szTargetDir = randomUUID()
  const dir = resolveCacheDir(szTargetDir)
  fs.mkdirSync(dir, { recursive: true })

  try {
    await receivedFile.mv(path.join(dir, filename))
  } catch (error) {
    console.error('File mv error:', error)
    res.status(500).send({
      result: false,
      error: 'upload failed'
    })
    return
  }

  res.send({
    result: true,
    szFileReady: true,
    szTargetDir,
    szFilenameUTF8: filename,
    szFilename: filename
  })
})

io.on('connection', function (ioSocket) {
  console.log('Client connected:', ioSocket.client.conn.remoteAddress)

  ioSocket.netSocket = net.createConnection(BBS_PORT, BBS_ADDR)
  ioSocket.tSocket = new TelnetSocket(ioSocket.netSocket)
  ioSocket.tSocket.decodeStream = iconv.decodeStream('euc-kr')

  ioSocket.netSocket.on('error', (error) => {
    console.error('BBS connection error:', error.message)
    ioSocket.emit('data', `\r\nBBS connection failed: ${error.message}\r\n`)
    ioSocket.disconnect(true)
  })

  ioSocket.tSocket.decodeStream.on('data', (data) => {
    ioSocket.emit('data', data.toString())
  })

  ioSocket.tSocket.on('do', (option) => {
    if (ACCEPTED_TELNET_OPTIONS.includes(option)) {
      ioSocket.tSocket.writeWill(option)

      if (option === TERMINAL_TYPE) {
        ioSocket.tSocket.writeSub(TERMINAL_TYPE, Buffer.from('VT100'))
      }
    } else {
      ioSocket.tSocket.writeWont(option)
    }
  })

  ioSocket.tSocket.on('will', (option) => {
    if (ACCEPTED_TELNET_OPTIONS.includes(option)) {
      ioSocket.tSocket.writeDo(option)
    } else {
      ioSocket.tSocket.writeDont(option)
    }
  })

  ioSocket.tSocket.on('close', () => {
    console.log('BBS disconnected:', ioSocket.client.conn.remoteAddress)
    ioSocket.disconnect(true)
  })

  ioSocket.tSocket.on('data', (buffer) => {
    if (ioSocket.rzTransmit) {
      ioSocket.rz.stdin.write(buffer)
    } else if (ioSocket.szTransmit) {
      ioSocket.sz.stdin.write(buffer)
    } else {
      ioSocket.tSocket.decodeStream.write(buffer)

      if (/B00000000000000/.exec(buffer.toString())) {
        startReceive(ioSocket)
      }

      if (/B0100/.exec(buffer.toString())) {
        startSend(ioSocket)
      }
    }
  })

  ioSocket.on('data', (data) => {
    ioSocket.tSocket.write(iconv.encode(String(data), 'euc-kr'))
  })

  ioSocket.on('sz-ready', (data) => {
    const targetDir = resolveCacheDir(data && data.szTargetDir)
    const filename = sanitizeTransferFilename(data && data.szFilename)
    if (!ENABLE_FILE_TRANSFER || !targetDir || !filename) {
      ioSocket.szFileReady = false
      return
    }

    ioSocket.szFileReady = true
    ioSocket.szTargetDir = data.szTargetDir
    ioSocket.szFilenameUTF8 = sanitizeTransferFilename(data.szFilenameUTF8) || filename
    ioSocket.szFilename = filename
  })

  ioSocket.on('error', (error) => {
    console.log('Client error:', error)
  })

  ioSocket.on('disconnect', () => {
    console.log('Client disconnected:', ioSocket.client.conn.remoteAddress)
    if (ioSocket.netSocket) {
      ioSocket.netSocket.destroy()
    }
  })
})

function startReceive(ioSocket) {
  if (!ENABLE_FILE_TRANSFER) {
    abortTransfer(ioSocket, '파일 전송 기능이 비활성화되어 있습니다.')
    return
  }

  ioSocket.rzTargetDir = randomUUID()
  const targetDir = resolveCacheDir(ioSocket.rzTargetDir)
  fs.mkdirSync(targetDir, { recursive: true })

  ioSocket.rzTransmit = true
  ioSocket.rz = spawn('rz', ['-e', '-E', '-vv'], {
    cwd: targetDir,
    detached: true
  })

  ioSocket.rz.stdout.on('data', (data) => {
    ioSocket.tSocket.write(data)
  })

  ioSocket.rz.stderr.on('data', (data) => {
    const decodedString = iconv.decode(data, 'euc-kr')

    const receiving = /Receiving: (.*)/.exec(decodedString)
    if (receiving) {
      ioSocket.rzFilename = sanitizeTransferFilename(receiving[1]) || 'download.bin'
      ioSocket.emit('rz-begin', { filename: ioSocket.rzFilename })
    }

    const pattern = /Bytes received: ([0-9 ]*)\/([0-9 ]*).*BPS:([0-9 ]*)/gi
    let result = null
    while ((result = pattern.exec(decodedString))) {
      const received = parseInt(result[1], 10)
      const total = parseInt(result[2], 10)
      const bps = parseInt(result[3], 10)

      ioSocket.emit('rz-progress', { received, total, bps })
    }
  })

  ioSocket.rz.on('error', (error) => {
    ioSocket.rzTransmit = false
    ioSocket.emit('rz-end', { code: 1, error: error.message })
  })

  ioSocket.rz.on('close', (code) => {
    ioSocket.rzTransmit = false
    const filename = moveReceivedFile(targetDir, ioSocket.rzFilename || 'download.bin')

    ioSocket.emit('rz-end', {
      code,
      url: filename ? `/file-cache/${ioSocket.rzTargetDir}/${encodeURIComponent(filename)}` : null
    })
  })
}

function startSend(ioSocket) {
  if (!ENABLE_FILE_TRANSFER || !ioSocket.szFileReady) {
    abortTransfer(ioSocket, '업로드할 파일이 준비되지 않았습니다.')
    return
  }

  const targetDir = resolveCacheDir(ioSocket.szTargetDir)
  const filename = sanitizeTransferFilename(ioSocket.szFilename)
  if (!targetDir || !filename || !fs.existsSync(path.join(targetDir, filename))) {
    abortTransfer(ioSocket, '업로드 파일을 찾을 수 없습니다.')
    return
  }

  ioSocket.szTransmit = true
  ioSocket.sz = spawn('sz', [filename, '-e', '-E', '-vv'], {
    cwd: targetDir,
    detached: true
  })

  ioSocket.sz.stdout.on('data', (data) => {
    ioSocket.tSocket.write(data)
  })

  ioSocket.sz.stderr.on('data', (data) => {
    const decodedString = iconv.decode(data, 'euc-kr')

    if (/Sending: (.*)/.exec(decodedString)) {
      ioSocket.emit('sz-begin', { filename: ioSocket.szFilenameUTF8 })
    }

    const pattern = /Bytes sent: ([0-9 ]*)\/([0-9 ]*).*BPS:([0-9 ]*)/gi
    let result = null
    while ((result = pattern.exec(decodedString))) {
      const sent = parseInt(result[1], 10)
      const total = parseInt(result[2], 10)
      const bps = parseInt(result[3], 10)

      ioSocket.emit('sz-progress', { sent, total, bps })
    }
  })

  ioSocket.sz.on('error', (error) => {
    ioSocket.szTransmit = false
    ioSocket.emit('sz-end', { code: 1, error: error.message })
  })

  ioSocket.sz.on('close', (code) => {
    ioSocket.szTransmit = false
    ioSocket.emit('sz-end', { code })
  })
}

function abortTransfer(ioSocket, message) {
  ioSocket.emit('data', `${message}\r\n`)
  ioSocket.netSocket.write(Buffer.from([
    24, 24, 24, 24, 24, 24, 24, 24, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 0
  ]))
}

function moveReceivedFile(targetDir, requestedFilename) {
  const filename = sanitizeTransferFilename(requestedFilename) || 'download.bin'
  const files = fs.readdirSync(targetDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)

  if (files.length === 0) {
    return null
  }

  const source = path.join(targetDir, files[0])
  const target = path.join(targetDir, filename)
  if (source !== target) {
    fs.renameSync(source, target)
  }

  return filename
}

function sanitizeTransferFilename(filename) {
  if (typeof filename !== 'string') {
    return null
  }

  const base = path.basename(filename).trim()
  if (!base || base !== filename.trim()) {
    return null
  }

  if (!/^[\x20-\x7e]+$/.test(base) || /[\\/:*?"<>|]/.test(base)) {
    return null
  }

  return base
}

function resolveCacheDir(segment) {
  if (typeof segment !== 'string' || !/^[0-9a-f-]{36}$/i.test(segment)) {
    return null
  }

  const resolved = path.resolve(FILE_CACHE_DIR, segment)
  if (!resolved.startsWith(FILE_CACHE_DIR + path.sep)) {
    return null
  }

  return resolved
}

function readPort(name, fallback) {
  const value = readPositiveInt(name, fallback)
  if (value < 1 || value > 65535) {
    return fallback
  }
  return value
}

function readPositiveInt(name, fallback) {
  const value = parseInt(process.env[name], 10)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

httpServer.listen(WEB_PORT, WEB_HOST, () => {
  console.log(`Listening on http://${WEB_HOST}:${WEB_PORT}`)
  console.log(`Proxy target: ${BBS_ADDR}:${BBS_PORT}`)
  console.log(`File transfer: ${ENABLE_FILE_TRANSFER ? 'enabled' : 'disabled'}`)
})
