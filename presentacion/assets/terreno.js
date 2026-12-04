// Relieve 3D del volcán Villarrica en WebGL2, sin librerías. La presentación crea una escena con
// Terreno.crear(canvas), la lleva a una vista con ir() y le entrega etiquetas HTML que la escena ubica en cada cuadro.
// Es un script clásico (no un módulo) para que funcione al abrir index.html directamente desde el disco.
(() => {
  const T = window.TERRENO;
  const EXAG = 1.35; // exageración vertical: el relieve real se ve plano a 50 km de distancia
  const RAD = Math.PI / 180;

  // ---------- Datos ----------
  // Alturas en decímetros como Uint16 en base64; la fila 0 es el borde norte.
  function alturas(b64) {
    const bin = atob(b64), n = bin.length >> 1, h = new Float32Array(n);
    for (let i = 0; i < n; i++) h[i] = (bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8)) / 10;
    return h;
  }
  // Máscaras en RLE: el agua como pares (inicio, largo) y el parque como pares (valor, largo).
  function mascara(runs, n) {
    const m = new Uint8Array(n);
    for (let k = 0; k < runs.length; k += 2) m.fill(255, runs[k], runs[k] + runs[k + 1]);
    return m;
  }
  function niveles(runs, n) {
    const m = new Uint8Array(n);
    for (let k = 0, i = 0; k < runs.length; k += 2) { m.fill(runs[k], i, i + runs[k + 1]); i += runs[k + 1]; }
    return m;
  }
  // Interpolación bilineal en coordenadas uv (0 a 1, con el centro de cada celda en (i + .5) / n), igual que el shader.
  function muestra(a, nx, nz, u, v) {
    const gx = Math.min(Math.max(u * nx - .5, 0), nx - 1.001), gz = Math.min(Math.max(v * nz - .5, 0), nz - 1.001);
    const i = gx | 0, j = gz | 0, fx = gx - i, fz = gz - j, k = j * nx + i;
    return (a[k] * (1 - fx) + a[k + 1] * fx) * (1 - fz) + (a[k + nx] * (1 - fx) + a[k + nx + 1] * fx) * fz;
  }
  const NX = T.nx, NZ = T.nz, W = T.ancho, H = T.alto;
  const [LON0, LON1] = T.lon, [LAT0, LAT1] = T.lat;
  const ALT = alturas(T.alt);

  // Parche de detalle (~12 m) sobre la ruta y el volcán. Hacia sus bordes se funde con el relieve general para no dejar escalón.
  const D = T.detalle, ALT_DET = alturas(D.alt);
  const HUECO = [(D.lon[0] - LON0) / (LON1 - LON0), (LAT1 - D.lat[1]) / (LAT1 - LAT0), (D.lon[1] - LON0) / (LON1 - LON0), (LAT1 - D.lat[0]) / (LAT1 - LAT0)];
  const FUNDE = .06;
  const fundido = (lu, lv) => { const e = Math.min(lu, lv, 1 - lu, 1 - lv) / FUNDE; return e <= 0 ? 0 : e >= 1 ? 1 : e * e * (3 - 2 * e); };

  // Coordenadas del mundo en metros: x hacia el este, y hacia arriba (exagerado) y z hacia el sur.
  function altura(lon, lat) {
    const u = (lon - LON0) / (LON1 - LON0), v = (LAT1 - lat) / (LAT1 - LAT0);
    const h = muestra(ALT, NX, NZ, u, v);
    const lu = (u - HUECO[0]) / (HUECO[2] - HUECO[0]), lv = (v - HUECO[1]) / (HUECO[3] - HUECO[1]), w = fundido(lu, lv);
    return w ? h + (muestra(ALT_DET, D.nx, D.nz, lu, lv) - h) * w : h;
  }
  function mundo(lon, lat, alt) {
    return [(lon - LON0) / (LON1 - LON0) * W - W / 2, (alt ?? altura(lon, lat)) * EXAG, (LAT1 - lat) / (LAT1 - LAT0) * H - H / 2];
  }

  // ---------- Matrices (columna mayor, como espera WebGL) ----------
  function perspectiva(fov, asp, near, far) {
    const f = 1 / Math.tan(fov / 2), nf = 1 / (near - far);
    return [f / asp, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0];
  }
  function mirar(e, t) {
    let z = [e[0] - t[0], e[1] - t[1], e[2] - t[2]]; const zl = Math.hypot(...z); z = z.map((v) => v / zl);
    let x = [z[2], 0, -z[0]]; const xl = Math.hypot(...x); x = x.map((v) => v / xl); // arriba = +y
    const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
    const d = (a) => -(a[0] * e[0] + a[1] * e[1] + a[2] * e[2]);
    return [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, d(x), d(y), d(z), 1];
  }
  function multiplicar(a, b) {
    const o = new Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
      o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
    return o;
  }

  // ---------- Shaders ----------
  // Dibuja el relieve general (u_det = 0, con un hueco donde va el parche) o el parche de detalle (u_det = 1).
  // a_uv fuera de [0, 1] marca la falda del parche, que cae unos metros para tapar las grietas con la malla general.
  const VS_TERRENO = `#version 300 es
  in vec2 a_uv;
  uniform sampler2D u_alt; uniform sampler2D u_altD; uniform mat4 u_vp; uniform vec2 u_size; uniform float u_exag;
  uniform vec4 u_rect; uniform float u_det; uniform float u_funde;
  out vec3 v_pos; out vec2 v_uv; out vec2 v_luv; out float v_h; out float v_w;
  float alt(sampler2D t, vec2 uv) {
    ivec2 s = textureSize(t, 0); vec2 g = uv * vec2(s) - .5; ivec2 i = ivec2(floor(g)); vec2 f = fract(g); ivec2 m = s - 1;
    float a = texelFetch(t, clamp(i, ivec2(0), m), 0).r, b = texelFetch(t, clamp(i + ivec2(1, 0), ivec2(0), m), 0).r;
    float c = texelFetch(t, clamp(i + ivec2(0, 1), ivec2(0), m), 0).r, d = texelFetch(t, clamp(i + ivec2(1, 1), ivec2(0), m), 0).r;
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  }
  void main() {
    vec2 l = clamp(a_uv, 0., 1.), g = mix(u_rect.xy, u_rect.zw, l);
    float falda = l == a_uv ? 0. : 1., h = alt(u_alt, g), w = 0.;
    if (u_det > .5) { vec2 e = min(l, 1. - l); w = smoothstep(0., u_funde, min(e.x, e.y)); h = mix(h, alt(u_altD, l), w); }
    v_h = h; v_uv = g; v_luv = l; v_w = w;
    v_pos = vec3((g.x - .5) * u_size.x, h * u_exag - falda * 80., (g.y - .5) * u_size.y);
    gl_Position = u_vp * vec4(v_pos, 1.);
  }`;

  // Color del satélite con la luz de la escena, sombras del relieve y oclusión de valles; mientras la imagen no carga, una paleta
  // de relieve suave (a lo Imhof) en los azules de la presentación. Nieve de noviembre sobre los 1.650 m en ambos casos.
  const FS_TERRENO = `#version 300 es
  precision highp float;
  in vec3 v_pos; in vec2 v_uv; in vec2 v_luv; in float v_h; in float v_w;
  uniform sampler2D u_nrm; uniform sampler2D u_nrmD; uniform sampler2D u_park; uniform vec4 u_hueco; uniform float u_det;
  uniform vec3 u_eye; uniform vec3 u_sun; uniform vec3 u_haze; uniform float u_fog; uniform float u_contour; uniform float u_borde;
  uniform sampler2D u_alt; uniform sampler2D u_ao; uniform sampler2D u_aoD; uniform sampler2D u_sat; uniform sampler2D u_satD; uniform float u_satOn;
  uniform vec2 u_size; uniform float u_exag;
  out vec4 o;
  float ruido(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
  // Sombra suave del relieve: avanza hacia el sol sobre la grilla general con pasos crecientes y guarda el margen más justo.
  float sombra(vec3 p, vec3 s) {
    float t = 60., r = 1.;
    for (int k = 0; k < 30; k++) {
      vec3 q = p + s * t; vec2 uv = q.xz / u_size + .5;
      if (any(lessThan(uv, vec2(0))) || any(greaterThan(uv, vec2(1))) || q.y > 3000. * u_exag) break;
      r = min(r, 10. * (q.y - texture(u_alt, uv).r * u_exag) / t);
      if (r < -.2) break;
      t = t * 1.2 + 30.;
    }
    return smoothstep(-.2, 1., r);
  }
  float ruidoSuave(vec2 p) {
    vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
    return mix(mix(ruido(i), ruido(i + vec2(1, 0)), f.x), mix(ruido(i + vec2(0, 1)), ruido(i + vec2(1, 1)), f.x), f.y);
  }
  // Grano de copas y rocas bajo la resolución del satélite (10 m): solo de cerca, y se apaga antes de parpadear.
  float octava(vec2 xz, float m) { return (ruidoSuave(xz / m) - .5) * (1. - smoothstep(.3, .9, fwidth(xz.x / m))); }
  float grano(vec2 xz, float dist) {
    return (octava(xz, 40.) * .35 + octava(xz, 14.) * .4 + octava(xz, 5.) * .25) * (1. - smoothstep(3000., 12000., dist));
  }
  vec3 lineal(vec3 c) { return pow(c, vec3(2.2)); }
  vec3 srgb(vec3 c) { return pow(max(c, 0.), vec3(1. / 2.2)); }
  void main() {
    if (u_det < .5 && all(greaterThan(v_uv, u_hueco.xy)) && all(lessThan(v_uv, u_hueco.zw))) discard;
    vec4 nw = texture(u_nrm, v_uv);
    if (u_det > .5) nw.xyz = mix(nw.xyz, texture(u_nrmD, v_luv).xyz, v_w);
    vec3 n = normalize(nw.xyz * 2. - 1.); float agua = smoothstep(.35, .65, nw.a);
    float h = v_h, pend = 1. - n.y;
    vec3 c = mix(vec3(.78, .83, .76), vec3(.50, .62, .57), smoothstep(320., 950., h));
    c = mix(c, vec3(.70, .67, .65), smoothstep(1400., 1800., h + pend * 450.));
    float nieve = smoothstep(1650., 1950., h - pend * 600. + (ruidoSuave(v_pos.xz / 70.) * .6 + ruidoSuave(v_pos.xz / 23.) * .4 - .5) * 170.);
    c = mix(c, vec3(.975, .985, 1.), nieve);
    float ao = texture(u_ao, v_uv).r;
    if (u_det > .5) ao = mix(ao, texture(u_aoD, v_luv).r, v_w);
    float sol = max(dot(n, u_sun), 0.);
    if (sol > 0.) sol *= sombra(v_pos + n * 15. * u_exag, u_sun);
    float cielo = (.5 + .5 * n.y) * (.35 + .65 * ao);
    vec3 luz = c * (vec3(.34, .39, .48) * cielo + vec3(.95, .9, .82) * sol) * 1.15;
    if (u_satOn > .5) {
      // El satélite ya trae su propia luz: se corrige en proporción a la luz de esta escena sobre un suelo plano.
      vec3 cieloL = vec3(.30, .36, .46), solL = vec3(1., .93, .82) * 1.35;
      vec3 L = cieloL * cielo + solL * sol, L0 = cieloL + solL * max(u_sun.y, .2);
      vec3 sat = texture(u_sat, v_uv).rgb;
      if (u_det > .5) sat = mix(sat, texture(u_satD, v_luv).rgb, v_w);
      sat = lineal(sat);
      float lum = dot(sat, vec3(.2126, .7152, .0722));
      sat = mix(vec3(lum), sat, .74) * 2.5;
      sat = sat / (1. + sat * .35);
      sat *= 1. + grano(v_pos.xz, length(v_pos - u_eye)) * .8 * (1. - nieve) * (1. - agua);
      vec3 rel = mix(vec3(1.), L / L0, .8);
      vec3 nv = vec3(.92, .94, .97) * L / L0 * .9;
      luz = srgb(mix(sat * rel, nv, nieve * .9));
    }
    vec3 v = normalize(u_eye - v_pos);
    float fresnel = pow(1. - max(v.y, 0.), 4.);
    vec3 lago = mix(vec3(.12, .27, .44), u_haze * .92, .15 + .55 * fresnel);
    lago += vec3(1., .96, .88) * pow(max(dot(reflect(-u_sun, vec3(0, 1, 0)), v), 0.), 90.) * .6;
    luz = mix(luz, lago, agua);
    float ch = h / 100., w = fwidth(ch), d = abs(fract(ch - .5) - .5);
    float curva = (1. - smoothstep(0., w * 1.1, d)) * (1. - smoothstep(.12, .45, w)) * (1. - agua);
    float maestra = 1. - step(.5, abs(mod(h + 250., 500.) - 250.) / 50.);
    luz *= 1. - curva * u_contour * (.18 + .14 * maestra) * (u_satOn > .5 ? .45 : 1.);
    float pk = texture(u_park, v_uv).r, pw = fwidth(pk);
    float borde = (1. - smoothstep(pw * .8, pw * 1.9, abs(pk - .5))) * step(.001, pw);
    luz = mix(luz, luz * vec3(1.03, 1., .97), pk * .5);
    luz = mix(luz, vec3(.71, .33, .16), borde * .7 * u_borde);
    float dist = length(v_pos - u_eye);
    vec2 e = min(v_uv, 1. - v_uv);
    float niebla = max(1. - exp(-pow(dist / u_fog, 1.7)), 1. - smoothstep(0., .07, min(e.x, e.y)));
    o = vec4(mix(luz, u_haze, niebla), 1.);
  }`;

  const VS_CIELO = `#version 300 es
  out vec2 v; void main() { vec2 p = vec2(gl_VertexID == 1 ? 3. : -1., gl_VertexID == 2 ? 3. : -1.); v = p * .5 + .5; gl_Position = vec4(p, 1., 1.); }`;
  const FS_CIELO = `#version 300 es
  precision highp float; in vec2 v; uniform vec3 u_haze; uniform vec3 u_top; out vec4 o;
  void main() { o = vec4(mix(u_haze, u_top, smoothstep(.3, 1., v.y)), 1.); }`;

  // Cinta del trazado: ancho en metros proporcional a la distancia de la cámara, así se lee igual de cerca y de lejos.
  const VS_CINTA = `#version 300 es
  in vec3 a_c; in vec2 a_s; in vec2 a_l;
  uniform mat4 u_vp; uniform float u_w; out vec2 l;
  void main() { l = a_l; gl_Position = u_vp * vec4(a_c + vec3(a_s.x, 0., a_s.y) * a_l.y * u_w, 1.); }`;
  const FS_CINTA = `#version 300 es
  precision highp float; in vec2 l; uniform float u_prog; uniform vec3 u_col; out vec4 o;
  void main() {
    if (l.x > u_prog) discard;
    float a = abs(l.y); vec3 c = a > .58 ? vec3(.975, .98, .99) : u_col;
    o = vec4(c, 1. - smoothstep(.9, 1., a));
  }`;

  function programa(gl, vs, fs) {
    const p = gl.createProgram();
    for (const [tipo, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const s = gl.createShader(tipo); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const nom = gl.getActiveUniform(p, i).name; u[nom] = gl.getUniformLocation(p, nom); }
    return { p, u };
  }

  function textura(gl, fmt, w, h, datos, lineal) {
    const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, fmt[0], w, h, 0, fmt[1], fmt[2], datos);
    // Con mipmaps, el borde del parque y las normales no se escalonan al verse de lejos.
    if (lineal) gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, lineal ? gl.LINEAR_MIPMAP_LINEAR : gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, lineal ? gl.LINEAR : gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  // Normales del relieve exagerado de una grilla de nx × nz celdas sobre ancho × alto metros; el alfa lleva el agua.
  function normales(a, nx, nz, ancho, alto, agua) {
    const out = new Uint8Array(nx * nz * 4), dx = ancho / nx, dz = alto / nz;
    const h = (i, j) => a[Math.min(Math.max(j, 0), nz - 1) * nx + Math.min(Math.max(i, 0), nx - 1)];
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
      const gx = -(h(i + 1, j) - h(i - 1, j)) / (2 * dx) * EXAG, gz = -(h(i, j + 1) - h(i, j - 1)) / (2 * dz) * EXAG;
      const l = Math.hypot(gx, 1, gz), k = (j * nx + i) * 4;
      out[k] = (gx / l * .5 + .5) * 255; out[k + 1] = (1 / l * .5 + .5) * 255; out[k + 2] = (gz / l * .5 + .5) * 255; out[k + 3] = agua ? agua[j * nx + i] : 0;
    }
    return out;
  }

  // Oclusión ambiental: cuánto se hunde cada celda respecto del relieve que la rodea a ~250 m y ~1 km
  // (medias por tabla de áreas sumadas). Los valles y quebradas quedan más oscuros; 255 es sin oclusión.
  function cavidades(a, nx, nz, ancho, alto) {
    const ac = new Float64Array((nx + 1) * (nz + 1)), f = nx + 1;
    for (let j = 0; j < nz; j++) { let fila = 0; for (let i = 0; i < nx; i++) { fila += a[j * nx + i]; ac[(j + 1) * f + i + 1] = ac[j * f + i + 1] + fila; } }
    const media = (i, j, r) => {
      const i0 = Math.max(i - r, 0), i1 = Math.min(i + r + 1, nx), j0 = Math.max(j - r, 0), j1 = Math.min(j + r + 1, nz);
      return (ac[j1 * f + i1] - ac[j0 * f + i1] - ac[j1 * f + i0] + ac[j0 * f + i0]) / ((i1 - i0) * (j1 - j0));
    };
    const celda = (ancho / nx + alto / nz) / 2, [r0, r1] = [250, 1000].map((m) => Math.max(1, Math.round(m / celda)));
    const lim = (x) => Math.min(Math.max(x, 0), 1), out = new Uint8Array(nx * nz);
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
      const h = a[j * nx + i];
      out[j * nx + i] = (1 - .5 * lim((media(i, j, r0) - h) / 70) - .5 * lim((media(i, j, r1) - h) / 260)) * 255;
    }
    return out;
  }

  // Malla de mx × mz vértices. La general pone cada vértice en el centro de su celda; el parche cubre [0, 1] exacto
  // y suma un anillo exterior (la falda) con uv fuera de rango.
  function malla(gl, prog, mx, mz, falda) {
    const ax = mx + (falda ? 2 : 0), az = mz + (falda ? 2 : 0), o = falda ? 1 : 0;
    const coord = (i, m) => falda ? (i - o) / (m - 1) : (i + .5) / m;
    const uv = new Float32Array(ax * az * 2);
    for (let j = 0; j < az; j++) for (let i = 0; i < ax; i++) { uv[(j * ax + i) * 2] = coord(i, mx); uv[(j * ax + i) * 2 + 1] = coord(j, mz); }
    const idx = new Uint32Array((ax - 1) * (az - 1) * 6);
    let q = 0;
    for (let j = 0; j < az - 1; j++) for (let i = 0; i < ax - 1; i++) {
      const a = j * ax + i; idx.set([a, a + ax, a + 1, a + 1, a + ax, a + ax + 1], q); q += 6;
    }
    const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, uv, gl.STATIC_DRAW);
    const la = gl.getAttribLocation(prog, 'a_uv'); gl.enableVertexAttribArray(la); gl.vertexAttribPointer(la, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    return { vao, n: idx.length };
  }

  // Trazado densificado cada 15 m, apoyado sobre el relieve y levantado unos metros para no hundirse entre muestras.
  function cinta(coords) {
    const pts = [];
    for (let k = 0; k < coords.length - 1; k++) {
      const [a, b] = [coords[k], coords[k + 1]];
      const pa = mundo(a[0], a[1]), pb = mundo(b[0], b[1]);
      const n = Math.max(1, Math.ceil(Math.hypot(pb[0] - pa[0], pb[2] - pa[2]) / 15));
      for (let s = 0; s < n; s++) { const t = s / n; pts.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]); }
    }
    pts.push(coords[coords.length - 1]);
    const w = pts.map(([lo, la]) => { const p = mundo(lo, la); p[1] += 9 * EXAG; return p; });
    const largo = [0];
    for (let k = 1; k < w.length; k++) largo.push(largo[k - 1] + Math.hypot(w[k][0] - w[k - 1][0], w[k][2] - w[k - 1][2]));
    const total = largo[largo.length - 1], v = [];
    for (let k = 0; k < w.length; k++) {
      const a = w[Math.max(k - 1, 0)], b = w[Math.min(k + 1, w.length - 1)];
      let tx = b[0] - a[0], tz = b[2] - a[2]; const tl = Math.hypot(tx, tz); tx /= tl; tz /= tl;
      for (const lado of [-1, 1]) v.push(...w[k], -tz, tx, largo[k] / total, lado);
    }
    return { datos: new Float32Array(v), n: w.length * 2, puntos: w, largo };
  }

  function crear(canvas) {
    const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, preserveDrawingBuffer: true });
    if (!gl) return null;
    const pt = programa(gl, VS_TERRENO, FS_TERRENO), pc = programa(gl, VS_CIELO, FS_CIELO), pr = programa(gl, VS_CINTA, FS_CINTA);

    const tAlt = textura(gl, [gl.R32F, gl.RED, gl.FLOAT], NX, NZ, ALT, false);
    const tNrm = textura(gl, [gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE], NX, NZ, normales(ALT, NX, NZ, W, H, mascara(T.agua, NX * NZ)), true);
    const F = T.parqueEscala;
    const tPark = textura(gl, [gl.R8, gl.RED, gl.UNSIGNED_BYTE], NX * F, NZ * F, niveles(T.parque, NX * F * NZ * F), true);
    const tAltD = textura(gl, [gl.R32F, gl.RED, gl.FLOAT], D.nx, D.nz, ALT_DET, false);
    const tNrmD = textura(gl, [gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE], D.nx, D.nz,
      normales(ALT_DET, D.nx, D.nz, W * (HUECO[2] - HUECO[0]), H * (HUECO[3] - HUECO[1])), true);

    const tAo = textura(gl, [gl.R8, gl.RED, gl.UNSIGNED_BYTE], NX, NZ, cavidades(ALT, NX, NZ, W, H), true);
    const tAoD = textura(gl, [gl.R8, gl.RED, gl.UNSIGNED_BYTE], D.nx, D.nz,
      cavidades(ALT_DET, D.nx, D.nz, W * (HUECO[2] - HUECO[0]), H * (HUECO[3] - HUECO[1])), true);
    // Filtrado anisótropo: sin él, el suelo se emborrona en las vistas rasantes.
    const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
    const afilar = (t) => { if (aniso) { gl.bindTexture(gl.TEXTURE_2D, t); gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT))); } };
    [tNrm, tNrmD].forEach(afilar);
    // Color del satélite (general y parche): llega como JPEG en data URI y se decodifica aparte;
    // hasta tener ambos se usa la paleta de relieve.
    const neutra = () => textura(gl, [gl.RGB8, gl.RGB, gl.UNSIGNED_BYTE], 1, 1, new Uint8Array(3), false);
    const tSat = neutra(), tSatD = neutra(), SAT = window.TERRENO_COLOR;
    let satListo = false;
    const imagen = (t, src) => { const img = new Image(); img.src = src; return img.decode().then(() => {
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB8, gl.RGB, gl.UNSIGNED_BYTE, img); gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      afilar(t);
    }); };
    if (SAT) Promise.all([imagen(tSat, SAT.general), imagen(tSatD, SAT.detalle)]).then(() => { satListo = true; pedir(); }, () => {});

    // Mallas a media resolución; el detalle fino lo ponen las normales por píxel.
    const general = malla(gl, pt.p, NX >> 1, NZ >> 1, false);
    const parche = malla(gl, pt.p, (D.nx + 1) >> 1, (D.nz + 1) >> 1, true);

    const ruta = cinta(T.ruta);
    const vaoR = gl.createVertexArray(); gl.bindVertexArray(vaoR);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, ruta.datos, gl.STATIC_DRAW);
    for (const [nom, n, off] of [['a_c', 3, 0], ['a_s', 2, 3], ['a_l', 2, 5]]) {
      const l = gl.getAttribLocation(pr.p, nom); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, n, gl.FLOAT, false, 28, off * 4);
    }
    gl.bindVertexArray(null);

    const HAZE = [.894, .925, .953], TOP = [.70, .80, .90];
    // Cada vista trae su sol (azimut desde el norte) para que la luz llegue desde arriba a la izquierda de la pantalla.
    const sol = (az, el = 30 * RAD) => [Math.sin(az * RAD) * Math.cos(el), Math.sin(el), -Math.cos(az * RAD) * Math.cos(el)];

    // ---------- Cámara ----------
    // Pose: objetivo [lon, lat, alt], distancia en metros, azimut (0 = cámara al sur mirando al norte), elevación y campo visual.
    let pose = null, desde = null, hacia = null, t0 = 0, dur = 0, salto = 0, vueltas = 0, curva = null;
    let prog = 0, progDesde = 0, progHacia = 0, pt0 = 0, trazoDur = 0;
    let px = 0, py = 0, tx = 0, ty = 0, etiquetas = [], cabeza = null, activo = false, raf = 0, ultimo = 0;
    // Resolución adaptable: si el equipo no sostiene ~35 cuadros por segundo, el lienzo baja de resolución por pasos.
    let base = [canvas.width, canvas.height], escala = 1, lento = 0;
    function redimensionar() { canvas.width = Math.round(base[0] * escala); canvas.height = Math.round(base[1] * escala); }
    const suave = (t) => t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    // Curvas de vuelo: «suave» acelera y frena; «picada» cae rápido y se asienta largo.
    const CURVAS = { suave, picada: (t) => 1 - Math.pow(1 - t, 4) };
    const mezclar = (a, b, t) => a + (b - a) * t;
    function interpolar(a, b, t) {
      const e = curva(t);
      const daz = ((b.az - a.az + 540) % 360) - 180 + vueltas * 360;
      const d = Math.exp(mezclar(Math.log(a.dist), Math.log(b.dist), e)) * (1 + salto * Math.sin(Math.PI * e));
      return { obj: a.obj.map((v, k) => mezclar(v, b.obj[k], e)), dist: d, az: a.az + daz * e, el: mezclar(a.el, b.el, e), fov: mezclar(a.fov, b.fov, e), borde: mezclar(a.borde, b.borde, e), oscila: mezclar(a.oscila, b.oscila, e), sol: a.sol + ((((b.sol - a.sol + 540) % 360) - 180) * e) };
    }
    function normalizar(p) {
      const obj = mundo(p.lon, p.lat, p.alt);
      return { obj, dist: p.dist, az: p.az, el: p.el, fov: p.fov ?? 34, borde: p.borde ?? 1, oscila: p.oscila ?? 1.6, sol: p.sol ?? 315 };
    }

    let vp = null, eye = null;
    function cuadro(ahora) {
      raf = 0;
      if (!pose) return;
      if (hacia) {
        const t = Math.min((ahora - t0) / dur, 1);
        pose = interpolar(desde, hacia, t);
        if (t >= 1) { pose = hacia; hacia = null; }
      }
      if (trazoDur) { const t = Math.min((ahora - pt0) / trazoDur, 1); prog = mezclar(progDesde, progHacia, 1 - Math.pow(1 - t, 3)); if (t >= 1) trazoDur = 0; }
      const dt = Math.min((ahora - (ultimo || ahora)) / 1000, .1); ultimo = ahora;
      lento = dt > .028 ? lento + 1 : Math.max(lento - 1, 0);
      if (lento > 40 && escala > .5) { escala *= .8; lento = 0; redimensionar(); }
      px += (tx - px) * (1 - Math.exp(-dt * 3)); py += (ty - py) * (1 - Math.exp(-dt * 3));
      dibujar(ahora);
      if (activo) raf = requestAnimationFrame(cuadro);
    }

    function dibujar(ahora) {
      const w = canvas.width, h = canvas.height;
      gl.viewport(0, 0, w, h);
      const deriva = Math.sin(ahora / 9000) * pose.oscila;
      const az = (pose.az + deriva + px * 5) * RAD, el = Math.max(4, pose.el + py * 2.5) * RAD;
      const o = pose.obj, d = pose.dist;
      eye = [o[0] + d * Math.cos(el) * Math.sin(az), o[1] + d * Math.sin(el), o[2] + d * Math.cos(el) * Math.cos(az)];
      vp = multiplicar(perspectiva(pose.fov * RAD, w / h, Math.max(d * .02, 30), d * 25 + 60000), mirar(eye, o));

      gl.disable(gl.DEPTH_TEST); gl.useProgram(pc.p);
      gl.uniform3fv(pc.u.u_haze, HAZE); gl.uniform3fv(pc.u.u_top, TOP);
      gl.bindVertexArray(null); gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.enable(gl.DEPTH_TEST); gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.useProgram(pt.p);
      gl.uniformMatrix4fv(pt.u.u_vp, false, vp); gl.uniform2f(pt.u.u_size, W, H); gl.uniform1f(pt.u.u_exag, EXAG);
      gl.uniform3fv(pt.u.u_eye, eye); gl.uniform3fv(pt.u.u_sun, sol(pose.sol)); gl.uniform3fv(pt.u.u_haze, HAZE);
      gl.uniform1f(pt.u.u_fog, d * 2.6 + 9000); gl.uniform1f(pt.u.u_contour, 1); gl.uniform1f(pt.u.u_borde, pose.borde ?? 1);
      gl.uniform4fv(pt.u.u_hueco, HUECO); gl.uniform1f(pt.u.u_funde, FUNDE);
      [tAlt, tNrm, tPark, tAltD, tNrmD, tAo, tAoD, tSat, tSatD].forEach((t, k) => { gl.activeTexture(gl.TEXTURE0 + k); gl.bindTexture(gl.TEXTURE_2D, t); });
      ['u_alt', 'u_nrm', 'u_park', 'u_altD', 'u_nrmD', 'u_ao', 'u_aoD', 'u_sat', 'u_satD'].forEach((nom, k) => gl.uniform1i(pt.u[nom], k));
      gl.uniform1f(pt.u.u_satOn, satListo ? 1 : 0);
      gl.uniform4f(pt.u.u_rect, 0, 0, 1, 1); gl.uniform1f(pt.u.u_det, 0);
      gl.bindVertexArray(general.vao); gl.drawElements(gl.TRIANGLES, general.n, gl.UNSIGNED_INT, 0);
      gl.uniform4fv(pt.u.u_rect, HUECO); gl.uniform1f(pt.u.u_det, 1);
      gl.bindVertexArray(parche.vao); gl.drawElements(gl.TRIANGLES, parche.n, gl.UNSIGNED_INT, 0);

      if (prog > 0) {
        gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(-4, -4);
        gl.useProgram(pr.p); gl.uniformMatrix4fv(pr.u.u_vp, false, vp);
        gl.uniform1f(pr.u.u_w, d * .0042); gl.uniform1f(pr.u.u_prog, prog); gl.uniform3fv(pr.u.u_col, [.71, .33, .16]);
        gl.bindVertexArray(vaoR); gl.drawArrays(gl.TRIANGLE_STRIP, 0, ruta.n);
        gl.disable(gl.BLEND); gl.disable(gl.POLYGON_OFFSET_FILL);
      }
      gl.bindVertexArray(null);
      ubicar();
    }

    // Lleva un punto del mundo a píxeles del lienzo de 1280 × 720.
    function proyectar(p) {
      const m = vp, x = p[0], y = p[1], z = p[2];
      const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
      if (cw <= 0) return null;
      return [((m[0] * x + m[4] * y + m[8] * z + m[12]) / cw * .5 + .5) * 1280, (1 - ((m[1] * x + m[5] * y + m[9] * z + m[13]) / cw * .5 + .5)) * 720];
    }
    function ubicar() {
      for (const e of etiquetas) {
        const base = proyectar(e.p);
        if (!base) { e.el.style.visibility = 'hidden'; continue; }
        e.el.style.visibility = '';
        if (e.alto) {
          const top = proyectar([e.p[0], e.p[1] + e.alto * EXAG, e.p[2]]);
          e.el.style.transform = `translate(${top[0]}px, ${top[1]}px)`;
          e.el.style.setProperty('--tallo', Math.max(0, base[1] - top[1]) + 'px');
        } else e.el.style.transform = `translate(${base[0]}px, ${base[1]}px)`;
      }
      if (cabeza) {
        const k = ruta.largo.findIndex((l) => l / ruta.largo[ruta.largo.length - 1] >= prog);
        const p = proyectar(ruta.puntos[k < 0 ? ruta.puntos.length - 1 : k]);
        if (p) cabeza.style.transform = `translate(${p[0]}px, ${p[1]}px)`;
        cabeza.style.opacity = prog > 0 && prog < 1 ? 1 : 0;
      }
    }

    function pedir() { if (!raf) raf = requestAnimationFrame(cuadro); }

    return {
      // Lleva la cámara a una pose; con ms = 0 salta sin animar. `arco` aleja la cámara a mitad del vuelo,
      // `giro` suma vueltas completas al azimut (con signo) y `curva` elige el ritmo ('suave' o 'picada').
      ir(p, ms = 0, { arco = 0, giro = 0, curva: c = 'suave' } = {}) {
        const destino = normalizar(p);
        if (!pose || !ms) { pose = destino; hacia = null; }
        else { desde = pose; hacia = destino; t0 = performance.now(); dur = ms; salto = arco; vueltas = giro; curva = CURVAS[c]; }
        pedir();
      },
      // Dibuja el trazado de Andeshandbook hasta `valor` (0 a 1).
      trazar(valor, ms = 0) {
        if (!ms) { prog = valor; trazoDur = 0; } else { progDesde = prog; progHacia = valor; pt0 = performance.now(); trazoDur = ms; }
        pedir();
      },
      // Etiquetas HTML con data-geo="lon,lat[,alto del tallo en m]"; la escena las ubica en cada cuadro.
      etiquetar(lista, punta) {
        etiquetas = lista.map((el) => {
          const [lon, lat, alto] = el.dataset.geo.split(',').map(Number);
          return { el, p: mundo(lon, lat), alto: alto || 0 };
        });
        cabeza = punta || null;
        pedir();
      },
      mirar(x, y) { tx = x; ty = y; },
      ajustar(w, h) { base = [w, h]; redimensionar(); pedir(); },
      activar(si) { activo = si; ultimo = 0; if (si) pedir(); },
    };
  }

  window.Terreno = { crear };
})();
