/**
 * USB / serial analyzer discovery + LAN TCP listener for MyLab desktop.
 * Serial: one COM port at a time. LAN: TCP server for Net/Wireless (ASTM/HL7).
 */

const net = require("net");
const os = require("os");

const DEFAULT_BAUD = 9600;
/** Factory Clinitek default. Used only if 9600 bytes are not ASCII. */
const CLINITEK_FALLBACK_BAUD = 57600;
/** Avoid 5000 — macOS Control Center often binds it. */
const DEFAULT_LAN_PORT = 5100;
const POLL_MS = 2500;
const ENQ = Buffer.from([0x05]);
const ACK = Buffer.from([0x06]);
const NAK = Buffer.from([0x15]);
const STX = 0x02;
const ETX = 0x03;
const ETB = 0x17;
const EOT = 0x04;
const VT = 0x0b;
const FS = 0x1c;

function loadSerialPort(log) {
  try {
    return require("serialport").SerialPort;
  } catch (err) {
    log("serialport module failed to load", err);
    return null;
  }
}

function listLocalIpv4() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces || {})) {
    for (const info of ifaces[name] || []) {
      if (info.family === "IPv4" && !info.internal) {
        out.push({ name, address: info.address });
      }
    }
  }
  // Prefer real LAN (DHCP) over APIPA 169.254.x / VPN noise so UI shows the
  // IP the analyzer should use first.
  out.sort((a, b) => {
    const score = (addr) => {
      if (addr.startsWith("169.254.")) return 2;
      if (addr.startsWith("10.") || addr.startsWith("192.168.") || /^172\.(1[6-9]|2\d|3[0-1])\./.test(addr))
        return 0;
      return 1;
    };
    return score(a.address) - score(b.address);
  });
  return out;
}

function createAnalyzerService({ log = console.log, getMainWindow } = {}) {
  const SerialPort = loadSerialPort(log);
  let pollTimer = null;
  let lastPortsJson = "[]";
  let openPort = null;
  let openPath = null;
  let usbOpening = false;
  let usbReopenTimer = null;
  let suppressUsbReopen = false;
  /** Last non-idle byte from the Clinitek. Heartbeats arrive about every 15s. */
  let lastUrineRxAt = 0;
  let rawBuffer = "";
  let lineCarry = "";
  let baudFlipLocked = false;
  let loadError = SerialPort
    ? null
    : "Serial driver not available. Rebuild desktop deps (serialport).";

  let lanServer = null;
  let lanPort = DEFAULT_LAN_PORT;
  let lanClients = 0;

  function send(channel, payload) {
    try {
      const win = typeof getMainWindow === "function" ? getMainWindow() : null;
      if (win && !win.isDestroyed()) {
        win.webContents.send(channel, payload);
      }
    } catch (err) {
      log("analyzer send failed", err);
    }
  }

  async function listPorts() {
    if (!SerialPort) return [];
    try {
      const ports = await SerialPort.list();
      return ports.map((p) => ({
        path: p.path,
        manufacturer: p.manufacturer || null,
        vendorId: p.vendorId || null,
        productId: p.productId || null,
        serialNumber: p.serialNumber || null,
        pnpId: p.pnpId || null,
        friendlyName: buildFriendlyName(p),
        likelyAnalyzer: isLikelyAnalyzer(p),
      }));
    } catch (err) {
      log("SerialPort.list failed", err);
      loadError = err && err.message ? err.message : String(err);
      return [];
    }
  }

  function buildFriendlyName(p) {
    const bits = [];
    if (p.manufacturer) bits.push(p.manufacturer);
    if (p.path) bits.push(p.path);
    return bits.join(" · ") || p.path || "Unknown port";
  }

  function isLikelyAnalyzer(p) {
    const hay = `${p.manufacturer || ""} ${p.pnpId || ""} ${p.path || ""}`.toLowerCase();
    if (/bluetooth|debug|incoming/i.test(hay)) return false;
    if (/usb|serial|ftdi|ch340|cp210|prolific|wch/i.test(hay)) return true;
    if (p.vendorId) return true;
    if (/usbserial|usbmodem|ttyUSB|ttyACM|COM\d+/i.test(p.path || "")) return true;
    return false;
  }

  async function pollOnce() {
    const ports = await listPorts();
    const json = JSON.stringify(ports.map((p) => p.path).sort());
    if (json !== lastPortsJson) {
      lastPortsJson = json;
      send("analyzers:ports", ports);
    }
    return ports;
  }

  function startPolling() {
    if (pollTimer) return;
    pollOnce().catch(() => {});
    pollTimer = setInterval(() => {
      pollOnce().catch(() => {});
    }, POLL_MS);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function closeActive() {
    if (openPort) {
      const port = openPort;
      openPort = null;
      openPath = null;
      lineCarry = "";
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000);
        try {
          if (port.isOpen) {
            port.close(() => {
              clearTimeout(timer);
              resolve();
            });
          } else {
            clearTimeout(timer);
            resolve();
          }
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
  }

  function pushBytes(path, text) {
    rawBuffer += text;
    if (rawBuffer.length > 200_000) {
      rawBuffer = rawBuffer.slice(-100_000);
    }
    lineCarry += text;
    const parts = lineCarry.split(/\r\n|\n|\r/);
    lineCarry = parts.pop() || "";
    for (const line of parts) {
      if (!line.length) continue;
      send("analyzers:data", {
        path,
        chunk: line,
        at: new Date().toISOString(),
      });
      // USB serial (Clinitek): one CR-terminated record is a full result.
      const record = line.replace(/[\x02\x03]/g, "");
      if (/^COM\d+/i.test(String(path)) && record.includes(",")) {
        log(`Clinitek USB record: ${record.slice(0, 180)}`);
        send("analyzers:message", {
          path,
          raw: record,
          at: new Date().toISOString(),
        });
        // ACK lets Send All move on to the next stored result.
        if (openPort && openPort.isOpen) {
          openPort.write(ACK, () => {});
          log("Clinitek USB tx ACK");
        }
      }
    }
    // Also notify that raw bytes arrived (for hex/live view)
    send("analyzers:raw", {
      path,
      chunk: text,
      at: new Date().toISOString(),
    });
  }

  async function openAndListen(path, options = {}) {
    if (!SerialPort) {
      throw new Error(loadError || "Serial driver not available");
    }
    if (!path) throw new Error("Port path required");
    const baudRate = Number(options.baudRate) || DEFAULT_BAUD;
    const dataBits = Number(options.dataBits) || 8;
    const stopBits = Number(options.stopBits) || 1;
    const parity = options.parity || "none";

    await closeActive();
    rawBuffer = "";
    lineCarry = "";

    return new Promise((resolve, reject) => {
      const port = new SerialPort({
        path,
        baudRate,
        dataBits,
        stopBits,
        parity,
        autoOpen: false,
      });

      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          port.close(() => {});
        } catch {
          /* driver still releasing the handle */
        }
        reject(new Error(`Opening ${path}: timed out`));
      }, 8000);

      port.open((err) => {
        if (settled) {
          if (!err) {
            try {
              port.close(() => {});
            } catch {
              /* ignore a late open */
            }
          }
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (err) {
          reject(err);
          return;
        }
        openPort = port;
        openPath = path;
        let astmCarry = Buffer.alloc(0);
        let astmRecords = "";

        const reply = (bytes, label) => {
          if (!port.isOpen) return;
          port.write(bytes, (writeErr) => {
            if (writeErr) log(`Clinitek USB ${label} failed`, writeErr);
            else log(`Clinitek USB tx ${label}`);
          });
        };

        port.on("data", (buf) => {
          try {
          if (!isIdleNoise(buf)) {
            lastUrineRxAt = Date.now();
            const preview = buf
              .toString("latin1")
              .replace(/[^\x20-\x7e]/g, ".")
              .slice(0, 180);
            log(
              `Clinitek USB rx ${buf.length}b @ ${baudRate} [${buf.toString("hex")}]: ${preview}`
            );
          }
          if (/^COM\d+/i.test(String(path))) {
            consumeClinitek(buf);
            return;
          }
          pushBytes(path, buf.toString("latin1"));
          } catch (err) {
            log("Clinitek USB read error", err);
          }
        });

        function consumeClinitek(buf) {
          if (buf.includes(0x05)) reply(ACK, "ACK");
          astmCarry = Buffer.concat([astmCarry, buf]);
          if (astmCarry.length > 200_000) {
            astmCarry = astmCarry.slice(-100_000);
          }

          while (astmCarry.length) {
            const b0 = astmCarry[0];
            if (b0 === 0x05) {
              astmCarry = astmCarry.slice(1);
              continue;
            }
            if (b0 === 0x04) {
              astmCarry = astmCarry.slice(1);
              const text = astmRecords.trim();
              astmRecords = "";
              if (text) {
                log(`Clinitek USB record: ${text.slice(0, 400)}`);
                send("analyzers:message", {
                  path,
                  raw: text,
                  at: new Date().toISOString(),
                });
              }
              continue;
            }
            if (b0 !== STX) {
              // Plain CSV record, CR terminated, no ASTM framing.
              const cr = astmCarry.indexOf(0x0d);
              if (cr < 0) break;
              const line = astmCarry.slice(0, cr).toString("latin1");
              astmCarry = astmCarry.slice(cr + 1);
              if (astmCarry[0] === 0x0a) astmCarry = astmCarry.slice(1);
              if (line.includes(",")) {
                log(`Clinitek USB record: ${line.slice(0, 400)}`);
                send("analyzers:message", {
                  path,
                  raw: line,
                  at: new Date().toISOString(),
                });
              }
              continue;
            }

            let marker = -1;
            for (let i = 1; i < astmCarry.length; i++) {
              if (astmCarry[i] === ETX || astmCarry[i] === ETB) {
                marker = i;
                break;
              }
            }
            if (marker < 0) break;
            const crlf = astmCarry.indexOf("\r\n", marker);
            if (crlf < 0) break;
            const frame = astmCarry.slice(0, crlf + 2);
            astmCarry = astmCarry.slice(crlf + 2);
            if (!astmChecksumOk(frame, marker)) {
              log("Clinitek USB bad checksum, NAK");
              reply(NAK, "NAK");
              continue;
            }
            const record = frame
              .slice(2, marker)
              .toString("latin1")
              .replace(/\r$/, "");
            if (record) astmRecords += `${record}\n`;
            log(`Clinitek USB frame: ${record.slice(0, 180)}`);
            reply(ACK, "ACK");
          }
        }

        port.on("error", (e) => {
          log(`Clinitek USB error on ${path}: ${e.message}`);
          send("analyzers:error", { path, error: e.message });
          scheduleUsbReopen();
        });

        port.on("close", () => {
          if (openPath === path) {
            openPort = null;
            openPath = null;
          }
          send("analyzers:closed", { path });
          scheduleUsbReopen();
        });

        if (typeof port.set === "function") {
          port.set({ dtr: true, rts: true }, () => {});
        }

        send("analyzers:opened", { path, baudRate });
        resolve({ ok: true, path, baudRate });
      });
    });
  }

  function astmChecksumOk(frame, marker) {
    let sum = 0;
    for (let i = 1; i <= marker; i++) sum = (sum + frame[i]) & 0xff;
    const got = frame.slice(marker + 1, marker + 3).toString("ascii");
    const expect = sum.toString(16).toUpperCase().padStart(2, "0");
    return got.toUpperCase() === expect;
  }

  function isIdleNoise(buf) {
    if (!buf || !buf.length) return true;
    for (const byte of buf) {
      if (byte !== 0x00 && byte !== 0xfe && byte !== 0xff) return false;
    }
    return true;
  }

  function looksLikeWrongBaud(buf) {
    if (!buf || buf.length < 12 || isIdleNoise(buf)) return false;
    let printable = 0;
    for (const byte of buf) {
      if (
        byte === 0x0d ||
        byte === 0x0a ||
        byte === 0x09 ||
        (byte >= 0x20 && byte <= 0x7e)
      ) {
        printable += 1;
      }
    }
    return printable / buf.length < 0.6;
  }

  function emitMessageComplete(source, text) {
    const cleaned = String(text || "");
    if (!cleaned.trim()) return;
    pushBytes(source, cleaned.endsWith("\r") ? cleaned : cleaned + "\r");
    send("analyzers:message", {
      path: source,
      raw: cleaned,
      at: new Date().toISOString(),
    });
  }

  function handleLanSocket(socket) {
    const remote = `${socket.remoteAddress || "?"}:${socket.remotePort || "?"}`;
    const source = `lan://${remote}`;
    lanClients += 1;
    send("analyzers:lanClient", {
      event: "connect",
      remote,
      clients: lanClients,
    });

    let buf = Buffer.alloc(0);

    socket.on("data", (chunk) => {
      // ASTM session: reply ACK to ENQ so the analyzer continues.
      if (chunk.includes(0x05)) {
        try {
          socket.write(ACK);
        } catch {
          /* ignore */
        }
      }

      buf = Buffer.concat([buf, chunk]);
      // drop ENQ from buffer
      if (buf.includes(0x05)) {
        buf = Buffer.from([...buf].filter((b) => b !== 0x05));
      }

      // MLLP (HL7): VT ... FS CR
      let handledMllp = false;
      while (true) {
        const start = buf.indexOf(VT);
        const end = buf.indexOf(FS);
        if (start >= 0 && end > start) {
          const frame = buf.slice(start + 1, end).toString("utf8");
          buf = buf.slice(end + 1);
          if (buf[0] === 0x0d) buf = buf.slice(1);
          emitMessageComplete(source, frame);
          handledMllp = true;
          continue;
        }
        break;
      }
      if (handledMllp && buf.length === 0) return;

      const ascii = buf.toString("utf8");
      // ASTM: complete on EOT or L| terminator record
      if (buf.includes(EOT) || /(?:^|\r|\n)\d*L\|/m.test(ascii)) {
        const text = ascii.replace(/\x04/g, "");
        buf = Buffer.alloc(0);
        emitMessageComplete(source, text);
      } else if (buf.length > 100_000) {
        const text = ascii;
        buf = Buffer.alloc(0);
        emitMessageComplete(source, text);
      } else {
        // live preview of partial data
        const preview = chunk.toString("utf8").replace(/\x05/g, "");
        if (preview.trim()) {
          send("analyzers:raw", {
            path: source,
            chunk: preview,
            at: new Date().toISOString(),
          });
        }
      }
    });

    socket.on("close", () => {
      lanClients = Math.max(0, lanClients - 1);
      if (buf.length) {
        emitMessageComplete(source, buf.toString("utf8").replace(/\x04/g, ""));
        buf = Buffer.alloc(0);
      }
      send("analyzers:lanClient", {
        event: "close",
        remote,
        clients: lanClients,
      });
    });

    socket.on("error", (err) => {
      send("analyzers:error", {
        path: source,
        error: err.message || String(err),
      });
    });
  }

  function startLan(port = DEFAULT_LAN_PORT) {
    const p = Number(port) || DEFAULT_LAN_PORT;
    if (lanServer) {
      return Promise.resolve({
        ok: true,
        already: true,
        port: lanPort,
        addresses: listLocalIpv4(),
      });
    }

    return new Promise((resolve) => {
      const server = net.createServer((socket) => handleLanSocket(socket));
      server.on("error", (err) => {
        lanServer = null;
        send("analyzers:error", {
          path: "lan",
          error: err.message || String(err),
        });
        resolve({ ok: false, error: err.message || String(err) });
      });
      server.listen(p, "0.0.0.0", () => {
        lanServer = server;
        lanPort = p;
        const addresses = listLocalIpv4();
        send("analyzers:lan", {
          listening: true,
          port: p,
          addresses,
        });
        resolve({ ok: true, port: p, addresses });
      });
    });
  }

  function stopLan() {
    return new Promise((resolve) => {
      if (!lanServer) {
        resolve({ ok: true, listening: false });
        return;
      }
      const server = lanServer;
      lanServer = null;
      try {
        server.close(() => {
          send("analyzers:lan", {
            listening: false,
            port: lanPort,
            addresses: listLocalIpv4(),
          });
          resolve({ ok: true, listening: false });
        });
      } catch (err) {
        resolve({
          ok: false,
          error: err && err.message ? err.message : String(err),
        });
      }
    });
  }

  function tcpProbe(host, port, timeoutMs = 800) {
    return new Promise((resolve) => {
      const socket = new net.Socket();
      let done = false;
      const finish = (ok, err) => {
        if (done) return;
        done = true;
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
        resolve({ port, ok, error: err || null });
      };
      socket.setTimeout(timeoutMs);
      socket.once("connect", () => finish(true));
      socket.once("timeout", () => finish(false, "timeout"));
      socket.once("error", (e) => finish(false, e.message || String(e)));
      try {
        socket.connect(port, host);
      } catch (e) {
        finish(false, e.message || String(e));
      }
    });
  }

  /**
   * Diagnose path to analyzer. Cellenium Net mode is push-to-LIS (we listen);
   * outbound connect only helps if the machine is acting as a TCP server.
   */
  async function probeHost(host, ports) {
    const h = String(host || "").trim();
    if (!h) return { ok: false, error: "Machine IP required" };
    const list = Array.isArray(ports) && ports.length
      ? ports.map(Number)
      : [5100, 2575, 5000, 22, 23, 80];
    const results = [];
    for (const p of list) {
      // eslint-disable-next-line no-await-in-loop
      results.push(await tcpProbe(h, p));
    }
    const open = results.filter((r) => r.ok).map((r) => r.port);
    const pcLan =
      listLocalIpv4().find((a) => a.address.startsWith("192.168.10."))?.address ||
      listLocalIpv4().find((a) => !a.address.startsWith("169.254."))?.address ||
      "PC-IP";
    const hint = !lanServer
      ? "Start LAN listen first — Cellenium pushes HL7 to this PC."
      : open.includes(Number(lanPort)) || open.includes(5100)
        ? "Machine is listening on HL7 port — use Connect to pull."
        : open.length
          ? `Cable OK (open: ${open.join(",")}). Machine does not serve HL7. On Transmit it must dial ${pcLan}:${lanPort}. If MyLab stays at clients=0, the analyzer is not opening that TCP session (check SETUP Server IP=${pcLan}, Status not Unconnected, Save + reboot). McAfee firewall can also block inbound :${lanPort}.`
          : "Cannot reach machine TCP ports. Check Ethernet cable and Local IP.";
    return {
      ok: true,
      host: h,
      openPorts: open,
      results,
      ourListen: { port: lanPort, listening: !!lanServer, selfConnectOk: !!lanServer },
      addresses: listLocalIpv4(),
      hint,
    };
  }

  let lanClientSocket = null;

  function disconnectLanClient() {
    if (lanClientSocket) {
      try {
        lanClientSocket.destroy();
      } catch {
        /* ignore */
      }
      lanClientSocket = null;
    }
  }

  /** Outbound TCP to analyzer (only if machine listens). Same HL7/ASTM framing. */
  function connectLan(host, port = DEFAULT_LAN_PORT) {
    const h = String(host || "").trim();
    const p = Number(port) || DEFAULT_LAN_PORT;
    if (!h) return Promise.resolve({ ok: false, error: "Machine IP required" });
    disconnectLanClient();
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const socket = net.connect({ host: h, port: p }, () => {
        socket.setTimeout(0);
        lanClientSocket = socket;
        handleLanSocket(socket);
        finish({ ok: true, host: h, port: p });
      });
      socket.setTimeout(5000);
      socket.once("timeout", () => {
        socket.destroy();
        finish({
          ok: false,
          error: `Timeout connecting to ${h}:${p} — machine is not accepting (Cellenium Net mode expects machine → PC, not PC → machine).`,
        });
      });
      socket.once("error", (err) => {
        finish({
          ok: false,
          error: err.message || String(err),
        });
      });
    });
  }

  function getStatus() {
    const portOpen = !!openPort && openPort.isOpen;
    const rxAge = lastUrineRxAt ? Date.now() - lastUrineRxAt : null;
    return {
      openPath,
      listening: portOpen,
      receiving: portOpen && rxAge != null && rxAge < 30000,
      lastRxAt: lastUrineRxAt || null,
      defaultBaud: DEFAULT_BAUD,
      rawPreview: rawBuffer.slice(-8000),
      available: !!SerialPort,
      error: loadError,
      lan: {
        listening: !!lanServer,
        port: lanPort,
        defaultPort: DEFAULT_LAN_PORT,
        clients: lanClients,
        addresses: listLocalIpv4(),
      },
    };
  }

  function getRawBuffer() {
    return rawBuffer;
  }

  function clearRawBuffer() {
    rawBuffer = "";
    lineCarry = "";
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function waitForUrineRx(ms) {
    if (lastUrineRxAt > 0) return Promise.resolve(true);
    const started = Date.now();
    return new Promise((resolve) => {
      const tick = () => {
        if (lastUrineRxAt > 0) resolve(true);
        else if (Date.now() - started >= ms) resolve(false);
        else setTimeout(tick, 250);
      };
      tick();
    });
  }

  function cancelUsbReopen() {
    if (usbReopenTimer) {
      clearTimeout(usbReopenTimer);
      usbReopenTimer = null;
    }
  }

  function scheduleUsbReopen() {
    if (suppressUsbReopen || usbOpening || usbReopenTimer) return;
    usbReopenTimer = setTimeout(() => {
      usbReopenTimer = null;
      if (usbOpening || (openPort && openPort.isOpen)) return;
      startUsb().catch((err) => log("Clinitek USB reopen failed", err));
    }, 1500);
  }

  let usbJob = null;

  /** Open the first FTDI USB serial port (Clinitek Status+ cable) at 57600 8N1. */
  async function startUsb(options = {}) {
    if (!SerialPort) return { ok: false, error: loadError || "No serial driver" };
    if (usbJob) {
      try {
        await usbJob;
      } catch {
        /* the in-flight open reports its own result */
      }
    }
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    usbJob = gate;
    try {
      return await openClinitek(options);
    } finally {
      release();
      if (usbJob === gate) usbJob = null;
    }
  }

  async function openClinitek(options = {}) {
    const force = !!options.force;
    cancelUsbReopen();
    suppressUsbReopen = true;
    try {
      if (force) {
        if (openPort) await closeActive();
        lastUrineRxAt = 0;
      } else if (openPort && openPort.isOpen) {
        return { ok: true, path: openPath, already: true };
      }

      const deadline = Date.now() + (force ? 90000 : 0);
      let attempt = 0;
      while (true) {
        attempt += 1;
        const ports = await listPorts();
        const ftdi = ports.find((p) => {
          const id = `${p.vendorId || ""} ${p.manufacturer || ""} ${p.pnpId || ""}`;
          return /0403|ftdi/i.test(id);
        });
        if (!ftdi) {
          log("Clinitek USB serial port not found");
          return { ok: false, error: "No FTDI serial port" };
        }
        usbOpening = true;
        try {
          baudFlipLocked = false;
          lastUrineRxAt = 0;
          const opened = await openAndListen(ftdi.path, {
            baudRate: CLINITEK_FALLBACK_BAUD,
            dataBits: 8,
            stopBits: 1,
            parity: "none",
          });
          log(`Clinitek USB listening on ${ftdi.path} @ ${CLINITEK_FALLBACK_BAUD}`);
          if (!force) return opened;
          const receiving = await waitForUrineRx(22000);
          return { ...opened, receiving };
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          const retryable = force && /access denied|timed out/i.test(msg) && Date.now() < deadline;
          if (retryable) {
            log(`COM port locked, clearing and retrying (${attempt})`);
            await sleep(1200);
          } else {
            log("Clinitek USB open failed", err);
            return { ok: false, error: msg };
          }
        } finally {
          usbOpening = false;
        }
      }
    } finally {
      suppressUsbReopen = false;
      if (!(openPort && openPort.isOpen)) scheduleUsbReopen();
    }
  }

  return {
    listPorts,
    startPolling,
    stopPolling,
    openAndListen,
    closeActive,
    startLan,
    startUsb,
    stopLan,
    probeHost,
    connectLan,
    disconnectLanClient,
    getStatus,
    getRawBuffer,
    clearRawBuffer,
  };
}

module.exports = { createAnalyzerService, DEFAULT_BAUD, DEFAULT_LAN_PORT };
