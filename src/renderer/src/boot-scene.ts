/**
 * 启动画面 3D 增强层（three.js）：日漫风夜幕小街·俯视角全景。
 *
 * 高机位俯瞰一条日式小商业街，画面里的每一件物体都认真建模：
 * - 街面：湿沥青霓虹倒影 + 斑马线 + 中央虚线 + 井盖
 * - 人行道：铺装路面 + 路缘石 + 黄色盲道触感铺路
 * - 店铺：楼体亮窗 + 屋顶（屋面板/空调外机/护栏/天窗暖光）+ 临街玻璃门面
 *   （便利店冷白、居酒屋暖橙挂灯笼、拉面店挂暖帘）+ 发光招牌 + 雨棚
 * - 街道家具：电线杆（横担/变压器/绝缘子）与悬垂电线、路灯与光池、
 *   自动贩卖机（饮料面板）、交通锥、行道树、盆栽、垃圾桶
 * - 车辆：路边停车（车身/车厢/车轮/尾灯）
 * - 行人：剪影小人沿人行道行走，带步态起伏
 * - 氛围：夜空 + 满月 + 星野 + 品牌星火 + 雾
 *
 * 架构约束：启动画面必须先于主 bundle 绘制，因此 three.js 不进主包——
 * 本文件是 index.html 里的第二个 module 入口，构建时独立成 chunk 与主包并行加载。
 * #boot-splash 自带的 CSS/SVG 占位场景负责零等待首帧；本模块就绪后把 WebGL
 * 画布淡入覆盖在占位层之上。WebGL 不可用、初始化抛错或 chunk 迟到时静默保留
 * 占位层，启动流程零风险。main.tsx 的 .done 淡出契约不变：splash 节点被移除
 * 时这里停止渲染循环并释放 GPU 资源。
 */
import * as THREE from 'three'

const splash = document.getElementById('boot-splash')
if (splash) {
  try {
    init(splash)
  } catch (error) {
    console.warn('[boot-scene] 3D 启动场景未启用，保留占位画面', error)
  }
}

function init(splash: HTMLElement): void {
  const reduceMotion =
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches

  const canvas = document.createElement('canvas')
  canvas.className = 'boot-3d-canvas'
  splash.appendChild(canvas)

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true })
  // DPR 上限 1.25：启动画面期间主线程正被主包解析占满，渲染像素越少越跟得上
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.25))

  const scene = new THREE.Scene()
  scene.fog = new THREE.Fog(0x10142e, 160, 900)

  // 俯视角：高机位斜看街道，街面全景是画面主体，天空只露顶部一条
  const camera = new THREE.PerspectiveCamera(48, 1, 0.1, 4000)
  camera.position.set(0, 36, 34)
  camera.lookAt(0, 0, -70)

  /* ================= 贴图工厂 ================= */
  function canvasTexture(
    w: number,
    h: number,
    draw: (g: CanvasRenderingContext2D) => void
  ): THREE.CanvasTexture {
    const c = document.createElement('canvas')
    c.width = w
    c.height = h
    const g = c.getContext('2d')!
    draw(g)
    const tex = new THREE.CanvasTexture(c)
    tex.colorSpace = THREE.SRGBColorSpace
    return tex
  }
  function glowTexture(inner: string, mid: string): THREE.CanvasTexture {
    return canvasTexture(256, 256, (g) => {
      const grad = g.createRadialGradient(128, 128, 6, 128, 128, 128)
      grad.addColorStop(0, inner)
      grad.addColorStop(0.42, mid)
      grad.addColorStop(1, 'rgba(0,0,0,0)')
      g.fillStyle = grad
      g.fillRect(0, 0, 256, 256)
    })
  }
  const warmGlowTex = glowTexture('rgba(255,220,160,0.5)', 'rgba(255,190,120,0.14)')
  const coolGlowTex = glowTexture('rgba(210,240,255,0.5)', 'rgba(160,210,255,0.14)')

  // 楼宇立面：亮窗格子
  function facadeTexture(seed: number, cols: number, rows: number, litRatio: number): THREE.CanvasTexture {
    return canvasTexture(128, 256, (g) => {
      g.fillStyle = '#0b0f26'
      g.fillRect(0, 0, 128, 256)
      let s = seed
      const rnd = (): number => {
        s = (s * 16807 + 17) % 2147483647
        return (s % 100000) / 100000
      }
      const cw = 128 / cols
      const ch = 256 / rows
      for (let r = 0; r < rows; r++) {
        for (let col = 0; col < cols; col++) {
          if (rnd() > litRatio) continue
          const warm = rnd() < 0.72
          g.fillStyle = warm ? 'rgba(255,214,140,0.95)' : 'rgba(150,220,255,0.9)'
          g.fillRect(col * cw + cw * 0.22, r * ch + ch * 0.24, cw * 0.56, ch * 0.5)
        }
      }
    })
  }
  // 屋顶板：面板缝 + 天窗暖光
  function roofTexture(seed: number): THREE.CanvasTexture {
    return canvasTexture(128, 128, (g) => {
      g.fillStyle = '#181f3d'
      g.fillRect(0, 0, 128, 128)
      g.strokeStyle = 'rgba(10,13,30,0.85)'
      g.lineWidth = 1
      for (let i = 0; i <= 4; i++) {
        g.beginPath()
        g.moveTo(i * 32, 0)
        g.lineTo(i * 32, 128)
        g.stroke()
        g.beginPath()
        g.moveTo(0, i * 32)
        g.lineTo(128, i * 32)
        g.stroke()
      }
      let s = seed
      const rnd = (): number => {
        s = (s * 16807 + 17) % 2147483647
        return (s % 100000) / 100000
      }
      if (rnd() < 0.65) {
        g.fillStyle = 'rgba(255,214,140,0.7)'
        g.fillRect(18 + rnd() * 64, 18 + rnd() * 64, 24, 16)
      }
    })
  }
  // 临街玻璃门面：按店铺类型分款（便利店冷白 / 居酒屋拉面暖橙 / 其他暖黄）
  function shopfrontTexture(kind: string): THREE.CanvasTexture {
    return canvasTexture(256, 64, (g) => {
      const grad = g.createLinearGradient(0, 0, 0, 64)
      if (kind === 'konbini') {
        grad.addColorStop(0, '#f2faff')
        grad.addColorStop(1, '#b8d9ef')
      } else if (kind === 'izakaya' || kind === 'ramen') {
        grad.addColorStop(0, '#ffd9a0')
        grad.addColorStop(1, '#c98a4a')
      } else {
        grad.addColorStop(0, '#e8d9b8')
        grad.addColorStop(1, '#9a8a68')
      }
      g.fillStyle = grad
      g.fillRect(0, 0, 256, 64)
      // 店内货架暗示
      g.fillStyle = 'rgba(60,50,40,0.35)'
      for (let i = 0; i < 5; i++) g.fillRect(10 + i * 48, 42, 30, 4)
      // 玻璃竖框
      g.fillStyle = '#141a30'
      for (let i = 0; i <= 8; i++) g.fillRect(i * 32 - 2, 0, 4, 64)
      // 入口门
      g.fillStyle = '#10142a'
      g.fillRect(112, 8, 32, 56)
      g.fillStyle = 'rgba(255,255,255,0.25)'
      g.fillRect(116, 12, 24, 48)
    })
  }
  // 贩卖机饮料面板
  function vendingFrontTexture(color: string): THREE.CanvasTexture {
    return canvasTexture(64, 128, (g) => {
      g.fillStyle = color
      g.fillRect(0, 0, 64, 128)
      const canColors = ['#ff5e5e', '#5ea0ff', '#ffd25e', '#7dff9a', '#ff9ad5', '#ffffff']
      for (let row = 0; row < 2; row++) {
        for (let i = 0; i < 5; i++) {
          g.fillStyle = 'rgba(20,24,44,0.85)'
          g.fillRect(6 + i * 11, 14 + row * 44, 8, 26)
          g.fillStyle = canColors[(i + row * 2) % canColors.length]
          g.fillRect(7 + i * 11, 16 + row * 44, 6, 20)
        }
      }
      g.fillStyle = 'rgba(20,24,44,0.9)'
      g.fillRect(20, 108, 24, 10)
    })
  }
  // 人行道铺装
  function pavementTexture(): THREE.CanvasTexture {
    return canvasTexture(128, 128, (g) => {
      g.fillStyle = '#1c2240'
      g.fillRect(0, 0, 128, 128)
      g.strokeStyle = 'rgba(12,15,32,0.9)'
      g.lineWidth = 2
      for (let i = 0; i <= 4; i++) {
        g.beginPath()
        g.moveTo(i * 32, 0)
        g.lineTo(i * 32, 128)
        g.stroke()
        g.beginPath()
        g.moveTo(0, i * 32)
        g.lineTo(128, i * 32)
        g.stroke()
      }
    })
  }
  // 盲道触感铺路：黄底圆点
  function tactileTexture(): THREE.CanvasTexture {
    return canvasTexture(64, 64, (g) => {
      g.fillStyle = '#d8b23a'
      g.fillRect(0, 0, 64, 64)
      g.fillStyle = 'rgba(120,90,20,0.55)'
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          g.beginPath()
          g.arc(8 + c * 16, 8 + r * 16, 4, 0, Math.PI * 2)
          g.fill()
        }
      }
    })
  }
  // 拉面店暖帘
  function norenTexture(color: string): THREE.CanvasTexture {
    return canvasTexture(64, 32, (g) => {
      g.fillStyle = color
      g.fillRect(0, 0, 64, 32)
      g.fillStyle = '#f2f2f2'
      g.beginPath()
      g.arc(32, 14, 8, 0, Math.PI * 2)
      g.fill()
      g.fillStyle = 'rgba(10,13,30,0.6)'
      for (let i = 1; i < 3; i++) g.fillRect(i * 21 - 1, 0, 2, 32)
    })
  }

  /* ================= 天空：夜空 + 满月 + 星野 ================= */
  const skyMat = new THREE.ShaderMaterial({
    uniforms: {
      uZenith: { value: new THREE.Color('#03040c') },
      uUpper: { value: new THREE.Color('#0a0f2e') },
      uMid: { value: new THREE.Color('#1b2456') },
      uHorizon: { value: new THREE.Color('#3d3f7e') },
      uHaze: { value: new THREE.Color('#10142e') }
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec2 vUv;
      uniform vec3 uZenith;
      uniform vec3 uUpper;
      uniform vec3 uMid;
      uniform vec3 uHorizon;
      uniform vec3 uHaze;
      void main() {
        float h = vUv.y;
        vec3 col = mix(uHorizon, uMid, smoothstep(0.470, 0.560, h));
        col = mix(col, uUpper, smoothstep(0.560, 0.720, h));
        col = mix(col, uZenith, smoothstep(0.720, 0.950, h));
        col = mix(uHaze, col, smoothstep(0.400, 0.440, h));
        float dither = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
        col += (dither - 0.5) * (1.5 / 255.0);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
    depthWrite: false
  })
  const sky = new THREE.Mesh(new THREE.PlaneGeometry(5200, 2400), skyMat)
  sky.position.set(0, 260, -1900)
  sky.renderOrder = -10
  scene.add(sky)

  const moon = new THREE.Mesh(
    new THREE.CircleGeometry(26, 64),
    new THREE.MeshBasicMaterial({ color: 0xf2f5ff, fog: false })
  )
  moon.position.set(130, 200, -1100)
  scene.add(moon)
  const moonGlow = new THREE.Mesh(
    new THREE.PlaneGeometry(230, 230),
    new THREE.MeshBasicMaterial({
      map: glowTexture('rgba(214,226,255,0.4)', 'rgba(150,170,255,0.12)'),
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false
    })
  )
  moonGlow.position.set(130, 200, -1104)
  scene.add(moonGlow)

  const STAR_COUNT = 260
  const starPos = new Float32Array(STAR_COUNT * 3)
  const starSize = new Float32Array(STAR_COUNT)
  const starPhase = new Float32Array(STAR_COUNT)
  const starColor = new Float32Array(STAR_COUNT * 3)
  const starPalette = [
    new THREE.Color('#e8ecff'),
    new THREE.Color('#cfc4ff'),
    new THREE.Color('#8ee8ff'),
    new THREE.Color('#ffd9c2')
  ]
  for (let i = 0; i < STAR_COUNT; i++) {
    const radius = 520 + Math.random() * 900
    const theta = Math.random() * Math.PI * 2
    const y = 130 + Math.random() * 540
    const horiz = Math.sqrt(Math.max(0.05, radius * radius - y * y))
    starPos[i * 3] = Math.cos(theta) * horiz
    starPos[i * 3 + 1] = y
    starPos[i * 3 + 2] = Math.sin(theta) * horiz - 300
    starSize[i] = 1.1 + Math.random() * 2.2
    starPhase[i] = Math.random()
    const c = starPalette[Math.random() < 0.72 ? 0 : 1 + Math.floor(Math.random() * 3)]
    starColor[i * 3] = c.r
    starColor[i * 3 + 1] = c.g
    starColor[i * 3 + 2] = c.b
  }
  const starGeo = new THREE.BufferGeometry()
  starGeo.setAttribute('position', new THREE.Float32BufferAttribute(starPos, 3))
  starGeo.setAttribute('aSize', new THREE.Float32BufferAttribute(starSize, 1))
  starGeo.setAttribute('aPhase', new THREE.Float32BufferAttribute(starPhase, 1))
  starGeo.setAttribute('aColor', new THREE.Float32BufferAttribute(starColor, 3))
  const starMat = new THREE.ShaderMaterial({
    uniforms: { uTime: { value: 0 } },
    vertexShader: /* glsl */ `
      attribute float aSize;
      attribute float aPhase;
      attribute vec3 aColor;
      varying vec3 vColor;
      varying float vTw;
      uniform float uTime;
      void main() {
        vColor = aColor;
        vTw = 0.3 + 0.7 * (0.5 + 0.5 * sin(uTime * (0.5 + aPhase * 1.4) + aPhase * 21.0));
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_PointSize = aSize * (900.0 / -mv.z);
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec3 vColor;
      varying float vTw;
      void main() {
        float d = length(gl_PointCoord - 0.5);
        float a = smoothstep(0.5, 0.06, d) * vTw;
        if (a < 0.02) discard;
        gl_FragColor = vec4(vColor, a);
      }
    `,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false
  })
  scene.add(new THREE.Points(starGeo, starMat))

  /* ================= 街面：湿沥青 + 标线 + 井盖 ================= */
  const streetMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uAsphalt: { value: new THREE.Color('#06081a') },
      uSheen: { value: new THREE.Color('#141a3c') }
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorld;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorld = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec3 vWorld;
      uniform float uTime;
      uniform vec3 uAsphalt;
      uniform vec3 uSheen;
      void main() {
        float dist = length(vWorld.xz - vec2(0.0, 34.0));
        vec3 col = mix(uAsphalt, uSheen, smoothstep(0.0, 260.0, dist));
        // 霓虹倒影：粉/青/橙三条光带贴着路缘，波纹向镜头流动
        float w = 1.0 + dist * 0.03;
        float laneP = exp(-pow((vWorld.x + 7.6) / w, 2.0));
        float laneC = exp(-pow((vWorld.x - 7.6) / w, 2.0));
        float laneO = exp(-pow((vWorld.x + 13.0) / (w * 1.4), 2.0));
        float bands = 0.5 + 0.5 * sin(dist * 2.0 + uTime * 1.6 + sin(vWorld.x * 0.7 + uTime * 0.5) * 1.1);
        bands = bands * bands * bands;
        float fade = 1.0 - smoothstep(60.0, 420.0, dist);
        col += vec3(1.0, 0.30, 0.53) * laneP * bands * fade * 0.55;
        col += vec3(0.21, 0.88, 1.0) * laneC * bands * fade * 0.50;
        col += vec3(1.0, 0.70, 0.28) * laneO * bands * fade * 0.35;
        col = mix(col, vec3(0.10, 0.11, 0.24), smoothstep(300.0, 900.0, dist));
        float dither = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
        col += (dither - 0.5) * (1.5 / 255.0);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
    depthWrite: true
  })
  const street = new THREE.Mesh(new THREE.PlaneGeometry(2400, 2400), streetMat)
  street.rotation.x = -Math.PI / 2
  street.position.set(0, 0, -700)
  scene.add(street)

  // 斑马线
  const stripeMat = new THREE.MeshBasicMaterial({ color: 0xcfd3da, transparent: true, opacity: 0.6 })
  const stripeGeo = new THREE.PlaneGeometry(0.6, 4.2)
  for (let i = 0; i < 7; i++) {
    const stripe = new THREE.Mesh(stripeGeo, stripeMat)
    stripe.rotation.x = -Math.PI / 2
    stripe.position.set(-7.2 + i * 2.4, 0.02, -30)
    scene.add(stripe)
  }
  // 中央虚线
  const dashMat = new THREE.MeshBasicMaterial({ color: 0xe8e4c8, transparent: true, opacity: 0.38 })
  const dashGeo = new THREE.PlaneGeometry(0.28, 2.6)
  for (let z = -16; z > -340; z -= 9) {
    const dash = new THREE.Mesh(dashGeo, dashMat)
    dash.rotation.x = -Math.PI / 2
    dash.position.set(0, 0.02, z)
    scene.add(dash)
  }
  // 井盖
  const manholeMat = new THREE.MeshBasicMaterial({ color: 0x10131f })
  const manholeRimMat = new THREE.MeshBasicMaterial({ color: 0x1c2233 })
  for (const [x, z] of [
    [3, -70],
    [-4, -150],
    [2, -240]
  ]) {
    const cover = new THREE.Mesh(new THREE.CircleGeometry(0.55, 20), manholeMat)
    cover.rotation.x = -Math.PI / 2
    cover.position.set(x, 0.015, z)
    scene.add(cover)
    const rim = new THREE.Mesh(new THREE.RingGeometry(0.55, 0.63, 20), manholeRimMat)
    rim.rotation.x = -Math.PI / 2
    rim.position.set(x, 0.016, z)
    scene.add(rim)
  }

  /* ================= 人行道 + 路缘石 + 盲道 ================= */
  const pavementTex = pavementTexture()
  pavementTex.wrapS = pavementTex.wrapT = THREE.RepeatWrapping
  pavementTex.repeat.set(2, 60)
  const walkMat = new THREE.MeshBasicMaterial({ map: pavementTex })
  const tactileTex = tactileTexture()
  tactileTex.wrapS = tactileTex.wrapT = THREE.RepeatWrapping
  tactileTex.repeat.set(1, 80)
  const curbMat = new THREE.MeshBasicMaterial({ color: 0x2a3050 })
  for (const side of [-1, 1] as const) {
    const walk = new THREE.Mesh(new THREE.BoxGeometry(4.4, 0.3, 420), walkMat)
    walk.position.set(side * 10.2, 0, -160)
    scene.add(walk)
    const curb = new THREE.Mesh(new THREE.BoxGeometry(0.35, 0.34, 420), curbMat)
    curb.position.set(side * 8.1, 0.02, -160)
    scene.add(curb)
    const tactile = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.32, 420), new THREE.MeshBasicMaterial({ map: tactileTex }))
    tactile.position.set(side * 8.9, 0.02, -160)
    scene.add(tactile)
  }

  /* ================= 店铺楼群 ================= */
  interface Sign {
    mat: THREE.MeshBasicMaterial
    glowMat: THREE.MeshBasicMaterial
    base: number
    phase: number
    speed: number
  }
  const signs: Sign[] = []
  const SIGN_COLORS: Record<string, string> = {
    konbini: '#35e0ff',
    izakaya: '#ff4d4d',
    ramen: '#ffb347',
    cafe: '#7dff9a',
    book: '#c17bff',
    generic: '#ff4d88'
  }
  const AWNING_COLORS: Record<string, number> = {
    konbini: 0x2e86c1,
    izakaya: 0x8a1f1f,
    ramen: 0xc0392b,
    cafe: 0x27ae60,
    book: 0x6c3483,
    generic: 0xd4a017
  }
  interface ShopSpec {
    side: -1 | 1
    z: number
    w: number
    h: number
    kind: 'konbini' | 'izakaya' | 'ramen' | 'cafe' | 'book' | 'generic'
    seed: number
  }
  const shopSpecs: ShopSpec[] = [
    { side: -1, z: -20, w: 16, h: 8, kind: 'ramen', seed: 11 },
    { side: -1, z: -62, w: 18, h: 9, kind: 'konbini', seed: 23 },
    { side: -1, z: -108, w: 16, h: 7.5, kind: 'izakaya', seed: 37 },
    { side: -1, z: -152, w: 18, h: 9.5, kind: 'book', seed: 41 },
    { side: -1, z: -200, w: 16, h: 8, kind: 'cafe', seed: 53 },
    { side: -1, z: -248, w: 18, h: 9, kind: 'generic', seed: 67 },
    { side: -1, z: -300, w: 16, h: 8.5, kind: 'ramen', seed: 71 },
    { side: 1, z: -38, w: 17, h: 8.5, kind: 'cafe', seed: 83 },
    { side: 1, z: -84, w: 18, h: 9.5, kind: 'izakaya', seed: 89 },
    { side: 1, z: -132, w: 16, h: 8, kind: 'konbini', seed: 97 },
    { side: 1, z: -180, w: 16, h: 8, kind: 'ramen', seed: 101 },
    { side: 1, z: -232, w: 16, h: 8, kind: 'book', seed: 103 },
    { side: 1, z: -284, w: 18, h: 9.5, kind: 'generic', seed: 107 },
    { side: 1, z: -340, w: 16, h: 8.5, kind: 'izakaya', seed: 109 }
  ]
  function addShop(spec: ShopSpec): void {
    const { side, z, w, h, kind, seed } = spec
    const g = new THREE.Group()
    // 楼体
    const body = new THREE.Mesh(
      new THREE.BoxGeometry(14, h, w),
      new THREE.MeshBasicMaterial({
        map: facadeTexture(seed, Math.max(4, Math.round(w / 2.4)), Math.max(3, Math.round(h / 2.8)), 0.3)
      })
    )
    body.position.set(side * 19, h / 2, 0)
    g.add(body)
    // 屋顶：屋面板 + 空调外机 + 护栏 + 天窗暖光（贴图内）
    const roof = new THREE.Mesh(
      new THREE.PlaneGeometry(14, w),
      new THREE.MeshBasicMaterial({ map: roofTexture(seed) })
    )
    roof.rotation.x = -Math.PI / 2
    roof.position.set(side * 19, h + 0.01, 0)
    g.add(roof)
    const acMat = new THREE.MeshBasicMaterial({ color: 0x2a3252 })
    const acCount = 1 + (seed % 2)
    for (let i = 0; i < acCount; i++) {
      const ac = new THREE.Mesh(new THREE.BoxGeometry(1.6, 1, 1.2), acMat)
      ac.position.set(side * (16.5 + i * 4), h + 0.5, -w / 4 + i * (w / 2.5))
      g.add(ac)
    }
    const railMat = new THREE.MeshBasicMaterial({ color: 0x232a4a })
    const rails: Array<[THREE.BufferGeometry, number, number]> = [
      [new THREE.BoxGeometry(14, 0.5, 0.08), side * 19, -w / 2],
      [new THREE.BoxGeometry(14, 0.5, 0.08), side * 19, w / 2],
      [new THREE.BoxGeometry(0.08, 0.5, w), side * 12.1, 0],
      [new THREE.BoxGeometry(0.08, 0.5, w), side * 25.9, 0]
    ]
    for (const [geo, px, pz] of rails) {
      const rail = new THREE.Mesh(geo, railMat)
      rail.position.set(px, h + 0.25, pz)
      g.add(rail)
    }
    // 临街玻璃门面
    const front = new THREE.Mesh(
      new THREE.PlaneGeometry(w - 1.6, 3.4),
      new THREE.MeshBasicMaterial({ map: shopfrontTexture(kind) })
    )
    front.position.set(side * 11.94, 1.85, 0)
    front.rotation.y = side === -1 ? Math.PI / 2 : -Math.PI / 2
    g.add(front)
    // 发光招牌 + 光晕
    const signColor = SIGN_COLORS[kind]
    const sign = new THREE.Mesh(
      new THREE.BoxGeometry(0.5, 1.5, w * 0.72),
      new THREE.MeshBasicMaterial({ color: signColor, transparent: true, opacity: 0.95 })
    )
    sign.position.set(side * 11.7, 4.9, 0)
    g.add(sign)
    const signGlow = new THREE.Mesh(
      new THREE.PlaneGeometry(w * 1.8, w * 1.8),
      new THREE.MeshBasicMaterial({
        map: glowTexture('rgba(255,255,255,0.32)', 'rgba(255,255,255,0.1)'),
        color: signColor,
        transparent: true,
        opacity: 0.45,
        blending: THREE.AdditiveBlending,
        depthWrite: false
      })
    )
    signGlow.position.set(side * 11.3, 4.9, 0)
    signGlow.rotation.y = side === -1 ? Math.PI / 2 : -Math.PI / 2
    g.add(signGlow)
    signs.push({
      mat: sign.material as THREE.MeshBasicMaterial,
      glowMat: signGlow.material as THREE.MeshBasicMaterial,
      base: 0.95,
      phase: seed * 0.7,
      speed: 0.6 + (seed % 5) * 0.2
    })
    // 雨棚
    const awning = new THREE.Mesh(
      new THREE.BoxGeometry(1.7, 0.1, w * 0.8),
      new THREE.MeshBasicMaterial({ color: AWNING_COLORS[kind] })
    )
    awning.position.set(side * 11.1, 3.7, 0)
    awning.rotation.z = side * -0.22
    g.add(awning)
    // 居酒屋：红灯笼串
    if (kind === 'izakaya') {
      const lanternMat = new THREE.MeshBasicMaterial({ color: 0xff6a4d })
      for (let i = 0; i < 4; i++) {
        const lantern = new THREE.Mesh(new THREE.SphereGeometry(0.28, 10, 8), lanternMat)
        lantern.position.set(side * 11.4, 3.1, -w * 0.3 + i * (w * 0.2))
        g.add(lantern)
      }
    }
    // 拉面店：暖帘
    if (kind === 'ramen' ) {
      const noren = new THREE.Mesh(
        new THREE.PlaneGeometry(w * 0.5, 1),
        new THREE.MeshBasicMaterial({ map: norenTexture('#1f3a6e'), side: THREE.DoubleSide })
      )
      noren.position.set(side * 11.8, 2.9, 0)
      noren.rotation.y = side === -1 ? Math.PI / 2 : -Math.PI / 2
      g.add(noren)
    }
    g.position.z = z
    scene.add(g)
    // 便利店：门口冷白光池
    if (kind === 'konbini') {
      const pool = new THREE.Mesh(
        new THREE.CircleGeometry(6, 32),
        new THREE.MeshBasicMaterial({
          map: coolGlowTex,
          transparent: true,
          blending: THREE.AdditiveBlending,
          depthWrite: false
        })
      )
      pool.rotation.x = -Math.PI / 2
      pool.position.set(side * 8.5, 0.17, z)
      scene.add(pool)
    }
  }
  for (const spec of shopSpecs) addShop(spec)

  /* ================= 街道家具 ================= */
  const poleMat = new THREE.MeshBasicMaterial({ color: 0x1a2030 })
  const wireMat = new THREE.LineBasicMaterial({ color: 0x2a3252 })

  // 电线杆对 + 横过街道的悬垂电线 + 沿街电线
  function addPolePair(z: number): void {
    for (const side of [-1, 1] as const) {
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.16, 8, 8), poleMat)
      pole.position.set(side * 11.3, 4.15, z)
      scene.add(pole)
      const arm = new THREE.Mesh(new THREE.BoxGeometry(2.4, 0.12, 0.12), poleMat)
      arm.position.set(side * 11.3, 7.6, z)
      arm.rotation.y = Math.PI / 2
      scene.add(arm)
      const transformer = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.28, 0.8, 10), poleMat)
      transformer.position.set(side * 11.3, 6.2, z + 0.45)
      scene.add(transformer)
      for (let i = -1; i <= 1; i++) {
        const insulator = new THREE.Mesh(
          new THREE.CylinderGeometry(0.05, 0.05, 0.22, 6),
          new THREE.MeshBasicMaterial({ color: 0x3a4468 })
        )
        insulator.position.set(side * 11.3 + i * 0.9, 7.78, z)
        scene.add(insulator)
      }
    }
    for (const [dz, sag] of [
      [0, 1.2],
      [0.5, 1.5]
    ] as const) {
      const pts: THREE.Vector3[] = []
      for (let k = 0; k <= 16; k++) {
        const t = k / 16
        pts.push(new THREE.Vector3(-11.3 + t * 22.6, 7.7 - sag * (1 - Math.pow(2 * t - 1, 2)), z + dz))
      }
      scene.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), wireMat))
    }
  }
  const poleZs = [-55, -155, -255]
  for (const z of poleZs) addPolePair(z)
  // 沿街电线：连接同侧相邻电线杆
  for (const side of [-1, 1] as const) {
    for (let i = 0; i < poleZs.length - 1; i++) {
      const z0 = poleZs[i]
      const z1 = poleZs[i + 1]
      const pts: THREE.Vector3[] = []
      for (let k = 0; k <= 8; k++) {
        const t = k / 8
        pts.push(
          new THREE.Vector3(
            side * 10.6,
            7.6 - 0.7 * (1 - Math.pow(2 * t - 1, 2)),
            z0 + (z1 - z0) * t
          )
        )
      }
      scene.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), wireMat))
    }
  }

  // 路灯：灯杆 + 灯臂 + 发光灯头 + 地面光池
  function addLamp(side: -1 | 1, z: number): void {
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.12, 6.4, 8), poleMat)
    pole.position.set(side * 11.7, 3.35, z)
    scene.add(pole)
    const arm = new THREE.Mesh(new THREE.BoxGeometry(1.6, 0.1, 0.1), poleMat)
    arm.position.set(side * 11.0, 6.5, z)
    scene.add(arm)
    const head = new THREE.Mesh(
      new THREE.BoxGeometry(0.7, 0.18, 0.35),
      new THREE.MeshBasicMaterial({ color: 0xffd9a0 })
    )
    head.position.set(side * 10.3, 6.42, z)
    scene.add(head)
    const pool = new THREE.Mesh(
      new THREE.CircleGeometry(4.2, 28),
      new THREE.MeshBasicMaterial({
        map: warmGlowTex,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false
      })
    )
    pool.rotation.x = -Math.PI / 2
    pool.position.set(side * 9.5, 0.18, z)
    scene.add(pool)
  }
  addLamp(-1, -95)
  addLamp(1, -195)
  addLamp(-1, -295)

  // 自动贩卖机：箱体 + 饮料面板 + 底座
  function addVending(side: -1 | 1, z: number, color: string): void {
    const g = new THREE.Group()
    const body = new THREE.Mesh(
      new THREE.BoxGeometry(1, 2, 1),
      new THREE.MeshBasicMaterial({ color: 0x141a34 })
    )
    body.position.y = 1.15
    g.add(body)
    const front = new THREE.Mesh(
      new THREE.PlaneGeometry(0.82, 1.6),
      new THREE.MeshBasicMaterial({ map: vendingFrontTexture(color) })
    )
    front.position.set(-side * 0.51, 1.2, 0)
    front.rotation.y = side === -1 ? Math.PI / 2 : -Math.PI / 2
    g.add(front)
    const base = new THREE.Mesh(
      new THREE.BoxGeometry(1.04, 0.16, 1.04),
      new THREE.MeshBasicMaterial({ color: 0x0a0e20 })
    )
    base.position.y = 0.23
    g.add(base)
    g.position.set(side * 9.6, 0.15, z)
    scene.add(g)
  }
  addVending(-1, -30, '#2fd6ff')
  addVending(-1, -128, '#ff5e8a')
  addVending(1, -58, '#ffc46b')
  addVending(1, -168, '#2fd6ff')
  addVending(1, -288, '#ff5e8a')

  // 交通锥
  function addCone(x: number, z: number): void {
    const cone = new THREE.Mesh(
      new THREE.ConeGeometry(0.24, 0.68, 12),
      new THREE.MeshBasicMaterial({ color: 0xe8642c })
    )
    cone.position.set(x, 0.5, z)
    scene.add(cone)
    const band = new THREE.Mesh(
      new THREE.CylinderGeometry(0.16, 0.19, 0.12, 12),
      new THREE.MeshBasicMaterial({ color: 0xf2f2f2 })
    )
    band.position.set(x, 0.52, z)
    scene.add(band)
  }
  addCone(6.8, -26)
  addCone(7.3, -34)
  addCone(-6.9, -300)

  // 行道树
  function addTree(side: -1 | 1, z: number): void {
    const trunk = new THREE.Mesh(
      new THREE.CylinderGeometry(0.1, 0.14, 1.5, 6),
      new THREE.MeshBasicMaterial({ color: 0x2a1f14 })
    )
    trunk.position.set(side * 10.6, 0.9, z)
    scene.add(trunk)
    const leafMat = new THREE.MeshBasicMaterial({ color: 0x1d3a2a })
    const c1 = new THREE.Mesh(new THREE.IcosahedronGeometry(0.85, 0), leafMat)
    c1.position.set(side * 10.6, 2.1, z)
    scene.add(c1)
    const c2 = new THREE.Mesh(new THREE.IcosahedronGeometry(0.6, 0), leafMat)
    c2.position.set(side * 10.6 + 0.4, 1.8, z + 0.3)
    scene.add(c2)
  }
  addTree(-1, -78)
  addTree(1, -148)
  addTree(-1, -228)
  addTree(1, -308)

  // 盆栽
  function addPlanter(side: -1 | 1, z: number): void {
    const pot = new THREE.Mesh(
      new THREE.CylinderGeometry(0.3, 0.24, 0.4, 10),
      new THREE.MeshBasicMaterial({ color: 0x3a2f22 })
    )
    pot.position.set(side * 9.3, 0.35, z)
    scene.add(pot)
    const bush = new THREE.Mesh(
      new THREE.IcosahedronGeometry(0.34, 0),
      new THREE.MeshBasicMaterial({ color: 0x24462f })
    )
    bush.position.set(side * 9.3, 0.72, z)
    scene.add(bush)
  }
  addPlanter(-1, -46)
  addPlanter(1, -104)
  addPlanter(-1, -186)
  addPlanter(1, -262)

  // 垃圾桶
  function addBin(side: -1 | 1, z: number): void {
    const bin = new THREE.Mesh(
      new THREE.CylinderGeometry(0.28, 0.24, 0.7, 10),
      new THREE.MeshBasicMaterial({ color: 0x2c3450 })
    )
    bin.position.set(side * 9.4, 0.5, z)
    scene.add(bin)
  }
  addBin(-1, -140)
  addBin(1, -216)

  /* ================= 路边停车 ================= */
  function addCar(x: number, z: number, color: number, flip: boolean): void {
    const g = new THREE.Group()
    const body = new THREE.Mesh(
      new THREE.BoxGeometry(1.8, 0.55, 4.3),
      new THREE.MeshBasicMaterial({ color })
    )
    body.position.y = 0.62
    g.add(body)
    const cabin = new THREE.Mesh(
      new THREE.BoxGeometry(1.6, 0.5, 2.1),
      new THREE.MeshBasicMaterial({ color: 0x10142a })
    )
    cabin.position.set(0, 1.12, flip ? 0.2 : -0.2)
    g.add(cabin)
    const wheelGeo = new THREE.CylinderGeometry(0.3, 0.3, 0.24, 12)
    const wheelMat = new THREE.MeshBasicMaterial({ color: 0x0a0c16 })
    for (const [wx, wz] of [
      [-0.85, 1.4],
      [0.85, 1.4],
      [-0.85, -1.4],
      [0.85, -1.4]
    ]) {
      const wheel = new THREE.Mesh(wheelGeo, wheelMat)
      wheel.rotation.z = Math.PI / 2
      wheel.position.set(wx, 0.3, wz)
      g.add(wheel)
    }
    const tailMat = new THREE.MeshBasicMaterial({ color: 0xff3b3b })
    for (const tx of [-0.6, 0.6]) {
      const tail = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.14, 0.06), tailMat)
      tail.position.set(tx, 0.62, flip ? -2.16 : 2.16)
      g.add(tail)
    }
    g.position.set(x, 0, z)
    scene.add(g)
  }
  addCar(6.4, -118, 0x3a4a7a, false)
  addCar(-6.4, -218, 0x6a3a3a, true)

  /* ================= 行人 ================= */
  interface Ped {
    group: THREE.Group
    z0: number
    speed: number
    dir: 1 | -1
    zMin: number
    zMax: number
  }
  const peds: Ped[] = []
  function addPed(side: -1 | 1, z0: number, color: number, speed: number, dir: 1 | -1): void {
    const g = new THREE.Group()
    const body = new THREE.Mesh(
      new THREE.CapsuleGeometry(0.26, 0.66, 4, 8),
      new THREE.MeshBasicMaterial({ color })
    )
    body.position.y = 0.98
    g.add(body)
    const head = new THREE.Mesh(
      new THREE.SphereGeometry(0.19, 10, 8),
      new THREE.MeshBasicMaterial({ color: 0xd9b08c })
    )
    head.position.y = 1.62
    g.add(head)
    g.position.set(side * 9.8, 0.15, z0)
    scene.add(g)
    peds.push({ group: g, z0, speed, dir, zMin: -320, zMax: -10 })
  }
  addPed(-1, -40, 0x2c3e6e, 0.55, -1)
  addPed(1, -90, 0x5e3a3a, 0.45, 1)
  addPed(-1, -170, 0x3a5e46, 0.5, -1)
  addPed(1, -250, 0x4a3a5e, 0.6, 1)

  /* ================= 品牌星火 ================= */
  function sparkShape(): THREE.Shape {
    const s = new THREE.Shape()
    s.moveTo(0, 1)
    s.quadraticCurveTo(0.16, 0.16, 1, 0)
    s.quadraticCurveTo(0.16, -0.16, 0, -1)
    s.quadraticCurveTo(-0.16, -0.16, -1, 0)
    s.quadraticCurveTo(-0.16, 0.16, 0, 1)
    return s
  }
  const sparkMat = new THREE.ShaderMaterial({
    vertexShader: /* glsl */ `
      varying vec2 vPos;
      void main() {
        vPos = position.xy;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec2 vPos;
      void main() {
        float t = clamp((vPos.x - vPos.y + 2.0) / 4.0, 0.0, 1.0);
        vec3 c = mix(vec3(1.0), vec3(0.863, 0.839, 1.0), smoothstep(0.0, 0.5, t));
        c = mix(c, vec3(0.557, 0.910, 1.0), smoothstep(0.5, 1.0, t));
        gl_FragColor = vec4(c, 1.0);
      }
    `,
    side: THREE.DoubleSide
  })
  const sparkGeo = new THREE.ShapeGeometry(sparkShape(), 12)
  const sparks: THREE.Mesh[] = []
  const sparkSpecs = [
    { x: -160, y: 210, z: -480, s: 6, glow: 42 },
    { x: 250, y: 250, z: -540, s: 4, glow: 26 }
  ]
  for (const spec of sparkSpecs) {
    const star = new THREE.Mesh(sparkGeo, sparkMat)
    star.position.set(spec.x, spec.y, spec.z)
    star.scale.setScalar(spec.s)
    const halo = new THREE.Mesh(
      new THREE.PlaneGeometry(spec.glow, spec.glow),
      new THREE.MeshBasicMaterial({
        map: glowTexture('rgba(200,240,255,0.5)', 'rgba(140,200,255,0.14)'),
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        fog: false
      })
    )
    halo.position.copy(star.position)
    halo.position.z -= 2
    sparks.push(star)
    scene.add(halo, star)
  }

  /* ================= 尺寸与渲染循环 ================= */
  function resize(): void {
    const w = Math.max(320, splash.clientWidth || window.innerWidth)
    const h = Math.max(240, splash.clientHeight || window.innerHeight)
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.25))
    renderer.setSize(w, h, false)
    camera.aspect = w / h
    camera.updateProjectionMatrix()
  }
  resize()
  window.addEventListener('resize', resize)

  function applyMotion(t: number): void {
    // 相机：高机位沿街道缓慢漂移前推
    const push = 1 - Math.pow(1 - Math.min(t / 3.2, 1), 3)
    camera.position.z = 34 - push * 6
    camera.position.y = 36 - push * 3
    camera.position.x = Math.sin(t * 0.31) * 0.35
    camera.lookAt(0, 0, -70 - push * 10)
    // 霓虹呼吸 + 偶发接触不良式闪烁
    for (let i = 0; i < signs.length; i++) {
      const s = signs[i]
      let k = 0.82 + 0.18 * Math.sin(t * s.speed + s.phase)
      if (Math.sin(t * 13.7 + i * 7.3) > 0.986) k *= 0.35
      s.mat.opacity = s.base * k
      s.glowMat.opacity = 0.5 * k
    }
    // 行人行走：沿人行道循环 + 步态起伏
    for (const p of peds) {
      const span = p.zMax - p.zMin
      const z = p.zMin + ((((p.z0 - p.zMin) + p.dir * t * p.speed) % span) + span) % span
      p.group.position.z = z
      p.group.position.y = 0.15 + Math.abs(Math.sin(t * 3.2 + p.z0)) * 0.04
    }
    for (let i = 0; i < sparks.length; i++) {
      sparks[i].rotation.z = t * (0.1 + i * 0.05)
      const breathe = 1 + Math.sin(t * 1.25 + i * 1.7) * 0.05
      sparks[i].scale.setScalar(sparkSpecs[i].s * breathe)
    }
    streetMat.uniforms.uTime.value = t
    starMat.uniforms.uTime.value = t
  }

  let raf = 0
  let last = 0
  let elapsed = 0
  function loop(now: number): void {
    if (!document.getElementById('boot-splash')) {
      dispose()
      return
    }
    const dt = last ? Math.min((now - last) / 1000, 0.05) : 0.016
    last = now
    elapsed += dt
    applyMotion(elapsed)
    renderer.render(scene, camera)
    canvas.classList.add('ready')
    raf = requestAnimationFrame(loop)
  }

  function dispose(): void {
    cancelAnimationFrame(raf)
    window.removeEventListener('resize', resize)
    scene.traverse((obj) => {
      const mesh = obj as THREE.Mesh
      if (mesh.geometry) mesh.geometry.dispose()
      const mat = mesh.material as THREE.Material | THREE.Material[] | undefined
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose())
      else if (mat) mat.dispose()
    })
    renderer.dispose()
  }

  if (reduceMotion) {
    applyMotion(0)
    renderer.render(scene, camera)
    canvas.classList.add('ready')
  } else {
    raf = requestAnimationFrame(loop)
  }
}