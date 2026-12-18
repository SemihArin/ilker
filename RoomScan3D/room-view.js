// RoomScan 3D — canlı "sanal oda" görünümü: taranan oda (TSDF önizleme mesh'i) bir maket gibi, tavanı kesik;
// içinde telefon (görüş konisi + gövde) ve yürünen yol. Telefonun rengi takip durumunu gösterir.
// Yerel uygulamada tarama ekranının altındaki pencerede (live.html), tarayıcıda AR katmanında kullanılır.
/* global ScanCore */
(function (root) {
  "use strict";
  const VS = `attribute vec3 aPos; attribute vec3 aNor; attribute vec3 aCol;
uniform mat4 uMVP; uniform float uFlat; uniform vec3 uColor; uniform float uClipY;
varying vec3 vC; varying float vY;
void main(){
  vY = aPos.y;
  if (uFlat > 0.5) vC = uColor;
  else { float l = 0.35 + 0.65*abs(dot(normalize(aNor), normalize(vec3(0.35,0.9,0.25)))); vC = aCol/255.*l; }
  gl_Position = uMVP*vec4(aPos,1.); gl_PointSize = 6.;
}`;
  const FS = `precision mediump float; varying vec3 vC; varying float vY; uniform float uClipY; uniform float uAlpha;
void main(){ if (vY > uClipY) discard; gl_FragColor = vec4(vC, uAlpha); }`;
  const STATE_COL = { ok: [0.2, 0.95, 0.5], pending: [1, 0.78, 0.2], held: [1, 0.78, 0.2], lost: [1, 0.3, 0.3], init: [0.75, 0.75, 0.75] };

  function RoomView(canvas) {
    const gl = canvas.getContext("webgl", { antialias: true, alpha: true, premultipliedAlpha: false }) || canvas.getContext("experimental-webgl");
    if (!gl) throw new Error("WebGL yok");
    const u32 = !!gl.getExtension("OES_element_index_uint");
    const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o)); return o; };
    const pr = gl.createProgram(); gl.attachShader(pr, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(pr);
    const A = { pos: gl.getAttribLocation(pr, "aPos"), nor: gl.getAttribLocation(pr, "aNor"), col: gl.getAttribLocation(pr, "aCol") };
    const U = {}; for (const n of ["uMVP", "uFlat", "uColor", "uClipY", "uAlpha"]) U[n] = gl.getUniformLocation(pr, n);
    const mb = { pos: gl.createBuffer(), nor: gl.createBuffer(), col: gl.createBuffer(), idx: gl.createBuffer() };
    const lb = gl.createBuffer();
    let nIdx = 0, bbox = null;
    const path = [];
    let phone = null, phoneState = "init", ghost = null;
    const view = { mode: "follow", yaw: 0, dist: 2.6, smooth: null };

    function setMesh(m) {
      if (!m || !m.vcount) return;
      if (!u32 && m.vcount > 65535) return;
      const col = new Float32Array(m.vcount * 3); for (let i = 0; i < col.length; i++) col[i] = m.col[i];
      gl.bindBuffer(gl.ARRAY_BUFFER, mb.pos); gl.bufferData(gl.ARRAY_BUFFER, m.pos, gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, mb.nor); gl.bufferData(gl.ARRAY_BUFFER, m.nor, gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, mb.col); gl.bufferData(gl.ARRAY_BUFFER, col, gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mb.idx); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, u32 ? m.idx : Uint16Array.from(m.idx), gl.DYNAMIC_DRAW);
      nIdx = m.idx.length;
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      for (let i = 0; i < m.vcount; i += 7) { const x = m.pos[i * 3], y = m.pos[i * 3 + 1], z = m.pos[i * 3 + 2]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; if (z < z0) z0 = z; if (z > z1) z1 = z; }
      bbox = { x0, y0, z0, x1, y1, z1 };
    }
    // M: kamera → oda (düzeltilmiş poz). state: ok | pending | held | lost | init
    function setPhone(M, state) {
      phoneState = state || "ok";
      if (state === "lost") { ghost = M ? Float32Array.from(M) : ghost; return; } // kayıpken son güvenilir konum gri kalır
      phone = Float32Array.from(M); ghost = null;
      const p = [M[12], M[13], M[14]], l = path[path.length - 1];
      if (!l || Math.hypot(p[0] - l[0], p[1] - l[1], p[2] - l[2]) > 0.05) { path.push(p); if (path.length > 4000) path.shift(); }
    }
    function lines(arr, color, alpha, mvp, mode) {
      gl.bindBuffer(gl.ARRAY_BUFFER, lb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(arr), gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(A.pos); gl.vertexAttribPointer(A.pos, 3, gl.FLOAT, false, 0, 0);
      gl.disableVertexAttribArray(A.nor); gl.disableVertexAttribArray(A.col);
      gl.uniform1f(U.uFlat, 1); gl.uniform3fv(U.uColor, color); gl.uniform1f(U.uAlpha, alpha); gl.uniformMatrix4fv(U.uMVP, false, mvp);
      gl.drawArrays(mode, 0, arr.length / 3);
    }
    // Telefon: gövde (ince kutu) + görüş konisi (0,5 m)
    function phoneGeom(M) {
      const tp = (x, y, z) => [M[0] * x + M[4] * y + M[8] * z + M[12], M[1] * x + M[5] * y + M[9] * z + M[13], M[2] * x + M[6] * y + M[10] * z + M[14]];
      const c = tp(0, 0, 0), d = 0.5, a = 0.42 * d, b = 0.32 * d;
      const q = [tp(-a, -b, -d), tp(a, -b, -d), tp(a, b, -d), tp(-a, b, -d)];
      const cone = []; for (const k of q) cone.push(...c, ...k);
      for (let i = 0; i < 4; i++) cone.push(...q[i], ...q[(i + 1) % 4]);
      const w = 0.04, h = 0.075, t = 0.006, B = [];
      const cor = [[-w, -h, -t], [w, -h, -t], [w, h, -t], [-w, h, -t], [-w, -h, t], [w, -h, t], [w, h, t], [-w, h, t]].map((v) => tp(v[1], v[0], v[2])); // sensör yatay: telefon dikey
      for (const [i, j] of [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]]) B.push(...cor[i], ...cor[j]);
      return { c, cone, body: B };
    }
    function draw() {
      const W = canvas.width = Math.max(1, Math.round(canvas.clientWidth * (window.devicePixelRatio || 1)));
      const H = canvas.height = Math.max(1, Math.round(canvas.clientHeight * (window.devicePixelRatio || 1)));
      gl.viewport(0, 0, W, H); gl.clearColor(0.06, 0.07, 0.09, 0.92); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      const P = phone || ghost;
      const tgt = P ? [P[12], P[13], P[14]] : bbox ? [(bbox.x0 + bbox.x1) / 2, (bbox.y0 + bbox.y1) / 2, (bbox.z0 + bbox.z1) / 2] : [0, 0, 0];
      // telefonun baktığı yön (yatay)
      let fx = 0, fz = -1; if (P) { fx = -P[8]; fz = -P[10]; const l = Math.hypot(fx, fz); if (l > 0.2) { fx /= l; fz /= l; } else { fx = 0; fz = -1; } }
      const baseYaw = Math.atan2(fx, -fz) + view.yaw;
      let eye, up = [0, 1, 0];
      if (view.mode === "top") {
        const span = bbox ? Math.max(bbox.x1 - bbox.x0, bbox.z1 - bbox.z0) : 5;
        eye = [tgt[0], tgt[1] + Math.max(4, span * 1.1), tgt[2] + 0.001]; up = [Math.sin(baseYaw), 0, -Math.cos(baseYaw)];
      } else eye = [tgt[0] - Math.sin(baseYaw) * view.dist, tgt[1] + view.dist * 0.75, tgt[2] + Math.cos(baseYaw) * view.dist];
      // yumuşak takip (sarsıntısız)
      if (!view.smooth) view.smooth = { eye: eye.slice(), tgt: tgt.slice() };
      for (let i = 0; i < 3; i++) { view.smooth.eye[i] += (eye[i] - view.smooth.eye[i]) * 0.2; view.smooth.tgt[i] += (tgt[i] - view.smooth.tgt[i]) * 0.25; }
      const Pm = ScanCore.perspective(view.mode === "top" ? 0.9 : 1.0, W / H, 0.05, 60), V = ScanCore.lookAt(view.smooth.eye, view.smooth.tgt, up), MVP = ScanCore.mul4(Pm, V);
      gl.useProgram(pr); gl.enable(gl.DEPTH_TEST); gl.disable(gl.BLEND);
      // tavanı kes: telefon yüksekliğinin 0,35 m üstü (maket görünümü)
      gl.uniform1f(U.uClipY, (P ? P[13] : bbox ? bbox.y1 : 10) + 0.35);
      if (nIdx) {
        gl.uniform1f(U.uFlat, 0); gl.uniform1f(U.uAlpha, 1); gl.uniformMatrix4fv(U.uMVP, false, MVP);
        gl.bindBuffer(gl.ARRAY_BUFFER, mb.pos); gl.enableVertexAttribArray(A.pos); gl.vertexAttribPointer(A.pos, 3, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, mb.nor); gl.enableVertexAttribArray(A.nor); gl.vertexAttribPointer(A.nor, 3, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, mb.col); gl.enableVertexAttribArray(A.col); gl.vertexAttribPointer(A.col, 3, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mb.idx); gl.drawElements(gl.TRIANGLES, nIdx, u32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT, 0);
      }
      gl.uniform1f(U.uClipY, 1e9);
      if (path.length > 1) { const a = []; for (const p of path) a.push(p[0], p[1] - 0.02, p[2]); lines(a, [0.95, 0.35, 0.3], 1, MVP, gl.LINE_STRIP); }
      gl.disable(gl.DEPTH_TEST); // telefon her zaman görünür (duvar arkasında kalsa da)
      if (ghost && phoneState === "lost") { const g = phoneGeom(ghost); lines(g.cone, [1, 0.3, 0.3], 1, MVP, gl.LINES); lines(g.body, [1, 0.3, 0.3], 1, MVP, gl.LINES); }
      else if (phone) { const g = phoneGeom(phone), col = STATE_COL[phoneState] || STATE_COL.ok; lines(g.cone, col, 1, MVP, gl.LINES); lines(g.body, [1, 1, 1], 1, MVP, gl.LINES); lines(g.c, col, 1, MVP, gl.POINTS); }
    }
    // dokunma: yatay sürükleme etrafında döndürür, iki parmak yakınlaştırır
    let drag = null;
    canvas.addEventListener("pointerdown", (e) => { drag = { x: e.clientX, y: e.clientY, yaw: view.yaw, dist: view.dist }; canvas.setPointerCapture && canvas.setPointerCapture(e.pointerId); });
    canvas.addEventListener("pointermove", (e) => { if (!drag) return; view.yaw = drag.yaw - (e.clientX - drag.x) * 0.01; view.dist = Math.max(0.8, Math.min(8, drag.dist * Math.exp((e.clientY - drag.y) * 0.005))); });
    canvas.addEventListener("pointerup", () => (drag = null)); canvas.addEventListener("pointercancel", () => (drag = null));
    return { setMesh, setPhone, draw, view, get pathLength() { return path.length; }, reset() { path.length = 0; phone = null; ghost = null; nIdx = 0; } };
  }
  root.RoomView = RoomView;
})(typeof self !== "undefined" ? self : this);
