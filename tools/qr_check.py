"""Proves QR sharing end to end with a pretend camera: a made QR code goes in as video and the real scanner has to find it.

    tools\\.venv\\Scripts\\python.exe tools\\qr_check.py                                    (the app on this computer)
    tools\\.venv\\Scripts\\python.exe tools\\qr_check.py https://leanderek.github.io/SprayWall/    (the published app)

For each size of code on the camera picture, a throwaway Chrome is started with a fake camera that plays a video of a QR code made
by the app's own code (a climb on the AV wall). A fresh app on that "phone" has the wall; it opens Share and import, taps Scan a
QR code, and has to land on the review screen with the climb, import it, and have it saved. Nothing leaves this computer.
"""
import base64
import json
import sys
import tempfile
import time
from pathlib import Path

from browser import Browser, Server

OK = "  ok   "
BAD = "  FAIL "
problems = []
W, H = 640, 480
FRAMES = 12


def check(condition, message):
    print((OK if condition else BAD) + message)
    if not condition:
        problems.append(message)


CLIMB = "{ name: 'Camera test', grade: 4, author: 'zeke', holds: '1:start,5:hand,9:finish,3:hand,7:foot' }"
APP = "const { app } = await import('./src/app.js');"

# The picture: the code, black on white, in the middle of a 640 x 480 frame. Only brightness is sent (the colour channels are plain grey).
MAKE_FRAME = """(async () => {
    const { makeQr, qrPixels } = await import('./src/domain/qr.js');
    const { climbToQrBytes } = await import('./src/domain/qrshare.js');
    const qr = makeQr(climbToQrBytes({ key: 'av-wall', name: 'AV wall' }, %s));
    const { pixels, side } = qrPixels(qr, %d);
    const luma = new Uint8Array(%d * %d).fill(255);
    const ox = Math.floor((%d - side) / 2), oy = Math.floor((%d - side) / 2);
    for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) luma[(oy + y) * %d + ox + x] = pixels[(y * side + x) * 4];
    let text = '';
    for (let i = 0; i < luma.length; i += 8192) text += String.fromCharCode(...luma.subarray(i, i + 8192));
    return JSON.stringify({ version: qr.version, level: qr.level, size: qr.size, side, b64: btoa(text) });
})()"""

SAVE_WALL = """(async () => {
    %s
    const canvas = document.createElement('canvas');
    canvas.width = 400; canvas.height = 500;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#808080'; ctx.fillRect(0, 0, 400, 500);
    const holds = [];
    for (let i = 0; i < 9; i++) holds.push({ id: i + 1, x: 0.2 + (i %% 3) * 0.3, y: 0.2 + Math.floor(i / 3) * 0.3, r: 0.05, outline: null });
    const image = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    await app.repo.saveWall({ key: 'av-wall', name: 'AV wall', image, imageWidth: 400, imageHeight: 500, holds, angle: null });
    return true;
})()""" % APP


def y4m(luma: bytes) -> bytes:
    """A short video (the same picture again and again) in the plain format Chrome's fake camera reads."""
    chroma = bytes([128]) * (W // 2 * H // 2)
    frame = b"FRAME\n" + luma + chroma + chroma
    return f"YUV4MPEG2 W{W} H{H} F10:1 Ip A1:1 C420jpeg\n".encode() + frame * FRAMES


def scenario(scale, base):
    print(f"A camera picture with each square {scale} pixels across (of {W} x {H})")
    maker = Browser(port=9345)
    try:
        maker.go(base)
        made = json.loads(maker.eval(MAKE_FRAME % (CLIMB, scale, W, H, W, H, W)))
    finally:
        maker.close()
    print(f"       the code: version {made['version']}, {made['size']} x {made['size']} squares, error correction {made['level']}")
    video = Path(tempfile.mkdtemp(prefix="spraywall-qr-")) / "code.y4m"
    video.write_bytes(y4m(base64.b64decode(made["b64"])))
    phone = Browser(port=9346, args=("--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", f"--use-file-for-fake-video-capture={video}"))
    try:
        phone.go(base)
        phone.choose_username("tester")  # with no Firebase project a fresh app asks for a name first
        phone.eval(SAVE_WALL)
        phone.go(base)
        phone.wait_for("!!document.querySelector('[aria-label=\"Share and import\"]')", seconds=30, what="the list")
        phone.eval("document.querySelector('[aria-label=\"Share and import\"]').click(); true")
        phone.wait_for("!![...document.querySelectorAll('.sheet button')].find((b) => b.textContent === 'Scan a QR code')", what="the Scan a QR code button")
        phone.eval("[...document.querySelectorAll('.sheet button')].find((b) => b.textContent === 'Scan a QR code').click(); true")
        started = time.time()
        phone.wait_for("!!document.querySelector('.scanner')", what="the camera screen")
        try:
            phone.wait_for("location.hash.startsWith('#/import')", seconds=25, what="the review screen")
            took = time.time() - started
        except RuntimeError:
            status = phone.eval("document.querySelector('.scan-status')?.textContent")
            check(False, f"the scanner found the code in the camera picture (it said: {status})")
            return
        check(True, f"the scanner found the code and went to the review screen ({took:.1f} s)")
        check(phone.eval("!document.querySelector('.scanner')"), "and the camera screen closed")
        phone.wait_for("document.body.textContent.includes('Camera test')", what="the climb on the review screen")
        text = phone.eval("document.body.textContent")
        check("by zeke" in text and "New" in text, "the review screen shows the climb, by zeke, as new")
        phone.eval("[...document.querySelectorAll('button')].find((b) => b.textContent === 'Import 1 climb').click(); true")
        try:
            phone.wait_for("location.hash.startsWith('#/climb/')", what="the climb after importing")
        except RuntimeError:
            where = phone.eval("(async () => { %s return JSON.stringify({ hash: location.hash, walls: (await app.repo.listWalls()).map((w) => w.key), active: (await app.repo.activeWall())?.key, wall: !!(await app.repo.getWall('av-wall')), text: document.body.textContent.slice(0, 200), toast: document.querySelector('.toast')?.textContent }); })()" % APP)
            check(False, f"the climb opened after importing (the phone was at {where}; errors {phone.console_errors()[:2]})")
            return
        saved = phone.eval("(async () => { %s const [c] = await app.repo.listClimbs('av-wall'); return JSON.stringify([c.name, c.grade, c.author, c.holds, c.comment]); })()" % APP)
        check(json.loads(saved) == ["Camera test", 4, "zeke", "1:start,3:hand,5:hand,7:foot,9:finish", ""], f"the climb was saved as it was made ({saved})")
        errors = phone.console_errors()
        check(not errors, f"no errors in the browser ({len(errors)}) {errors[:2]}")
    finally:
        phone.close()


def main():
    live = sys.argv[1] if len(sys.argv) > 1 else None  # the address of a published copy, to check that instead
    server = None if live else Server(8098).start()
    base = (live.split("?")[0].split("#")[0] + "?nosw=1&nosync") if live else "http://localhost:8098/site/?nosw=1&nosync"
    try:
        for scale in (8, 5):
            scenario(scale, base)
    finally:
        if server:
            server.stop()
    print("ALL OK" if not problems else f"{len(problems)} PROBLEM(S)")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
