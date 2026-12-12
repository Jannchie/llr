r"""往任意一个三平面 ZcTask 的输入里灌一张覆盖整个 RGB 立方体的网格,抓它的输出。

为什么要有它:「逐位验证」以前都是拿真实照片的 tile 去比,照片里碰不到的输入区域
就从来没被验过 —— LinearMatrix16 的二次抬升(PIPELINE.md §5.6)就是这样漏掉的:
普通照片里没有又亮又饱和的像素,那一项恒为 0。这个工具不挑照片,直接把
0..16383 的立方体网格(每像素一个颜色,和邻域无关)喂给阶段,输出就是这个阶段在
整个输入空间上的真值表。逐像素的阶段(矩阵、SSCS、MainGamma ...)直接可比;
有邻域的阶段(ITP、降噪)不适用。

在 tile 的 onEnter 里改写三个平面,onLeave 读回(这些阶段原地改平面,
export_stage_frame.py 用的是同一个指针)。tile 序号数的是该阶段的执行次数,
预览渲染时 35 块 tile + 1 张缩略图。

用法(Windows 系统 Python,需要 frida):
    python stage_inject.py <ARW> <Task> [--tile 17] [--levels 100] [--secs 90] [--out 名字]
产物:tools/stageprobe/inj_<名字>.npz,键 inp / out:(N, 3) uint16,同一顺序。
"""
import json
import os
import subprocess
import sys
import time

import frida
import numpy as np

EXE = r"C:\Program Files\Sony\Imaging Edge\Edit.exe"
SCR = os.path.dirname(os.path.abspath(__file__))

JS = r"""
const base = Process.getModuleByName('Edit.exe').base;
const TILE = TILEJS, LV = LVJS, N = LV.length;
let seq = 0, sent = false;

function planes(task) {
  const set = task.add(8).readPointer();
  if (set.isNull()) return null;
  const out = [];
  for (let k = 0; k < 3; k++) {
    const p = set.add(8 + k * 8).readPointer();
    if (p.isNull()) return null;
    out.push({w: p.add(8).readS32(), h: p.add(12).readS32(),
              stride: p.add(0x14).readS32(), data: p.add(0x20).readPointer()});
  }
  return out;
}

// Pixel i (row-major over the tile) carries grid point i mod N^3:
// R = LV[i % N], G = LV[(i / N) % N], B = LV[(i / N^2) % N].
function value(i, k) {
  const j = i % (N * N * N);
  const d = k === 0 ? 1 : k === 1 ? N : N * N;
  return LV[Math.floor(j / d) % N];
}

function dump(P) {
  const w = P[0].w, h = P[0].h;
  const buf = new ArrayBuffer(w * h * 3 * 2);
  const o = new Uint16Array(buf);
  for (let k = 0; k < 3; k++) {
    const p = P[k], per = p.stride >> 1;
    const raw = new Uint16Array(p.data.readByteArray(p.h * p.stride));
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) o[(y * w + x) * 3 + k] = raw[y * per + x];
  }
  return buf;
}

Interceptor.attach(base.add(RVAJS), {
  onEnter(a) {
    const idx = seq++;
    this.hit = (idx === TILE) && !sent;
    if (!this.hit) return;
    this.task = a[1];
    const P = planes(a[1]);
    if (!P) { this.hit = false; return; }
    const w = P[0].w, h = P[0].h;
    for (let k = 0; k < 3; k++) {
      const p = P[k], per = p.stride >> 1;
      const row = new Uint16Array(per);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < per; x++) row[x] = value(y * w + Math.min(x, w - 1), k);
        p.data.add(y * p.stride).writeByteArray(row.buffer);
      }
    }
    this.inbuf = dump(P);
    this.geom = {w: w, h: h};
  },
  onLeave() {
    if (!this.hit || sent) return;
    sent = true;
    send({tag: 'in', geom: this.geom}, this.inbuf);
    send({tag: 'out', geom: this.geom}, dump(planes(this.task)));
  }
});
send({info: 'armed'});
"""


def levels(n: int) -> list[int]:
    """n values over 0..16383: half spaced evenly, half geometrically, so the
    shadows get as many points as the highlights; both ends included."""
    lin = np.linspace(0, 16383, n - n // 2)
    geo = np.geomspace(4, 16383, n // 2)
    v = np.unique(np.rint(np.concatenate([lin, geo])).astype(int))
    while len(v) < n:  # rounding merged a few in the shadows; fill the gaps
        gaps = np.diff(v)
        i = int(np.argmax(gaps))
        v = np.sort(np.append(v, v[i] + gaps[i] // 2))
    return [int(x) for x in v[:n]]


def _opt(flag, default):
    return sys.argv[sys.argv.index(flag) + 1] if flag in sys.argv else default


def main():
    arw, task = sys.argv[1], sys.argv[2]
    tile = int(_opt("--tile", "17"))
    n = int(_opt("--levels", "100"))
    secs = float(_opt("--secs", "90"))
    name = _opt("--out", task)
    with open(os.path.join(SCR, "task_execs.json"), encoding="utf-8") as f:
        rva = json.load(f)[task]["rva"]
    lv = levels(n)
    js = (JS.replace("TILEJS", str(tile)).replace("LVJS", json.dumps(lv))
          .replace("RVAJS", str(rva)))

    store = {}

    def on_message(msg, data):
        if msg["type"] != "send":
            print("  !", msg, flush=True)
            return
        p = msg["payload"]
        if "info" in p:
            print("  ", p, flush=True)
            return
        g = p["geom"]
        store[p["tag"]] = np.frombuffer(data, "<u2").reshape(g["h"] * g["w"], 3).copy()
        print(f"   {p['tag']} {g['w']}x{g['h']}", flush=True)

    subprocess.run(["taskkill", "/F", "/IM", "Edit.exe"], capture_output=True, check=False)
    time.sleep(1.0)
    pid = frida.spawn([EXE, arw])
    session = frida.attach(pid)
    script = session.create_script(js)
    script.on("message", on_message)
    script.load()
    frida.resume(pid)
    deadline = time.time() + secs
    while time.time() < deadline and "out" not in store:
        time.sleep(0.2)
    try:
        session.detach()
        frida.kill(pid)
    except Exception:
        pass
    if "out" not in store:
        raise SystemExit("没抓到")
    os.makedirs(os.path.join(SCR, "stageprobe"), exist_ok=True)
    dest = os.path.join(SCR, "stageprobe", f"inj_{name}.npz")
    np.savez_compressed(dest, inp=store["in"], out=store["out"], levels=np.array(lv),
                        meta=np.array([tile, n]))
    print("SAVED", dest, f"{len(store['in'])} px, {min(len(store['in']), n ** 3)} distinct")


if __name__ == "__main__":
    main()
