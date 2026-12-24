// The dock's glass: one WebGL pass that draws a set of rounded shapes which melt into each other,
// with a lit rim, an inner bevel and a soft shadow, on a clear window. It can't bend or blur what is
// behind the window, because a page never sees other apps; the material is honest about that and
// holds enough tint for text to stay readable over anything. Without WebGL, dock.css draws plain panels.

export type GlassShape = { x: number; y: number; w: number; h: number; r: number; melt: number; bevel: number; tint: readonly number[] };
export type GlassLook = { dark: boolean; /** Drawn with a plain outline (more contrast). */ outline: boolean; glow: readonly number[]; glowAmount: number };
export type Glass = { draw(shapes: readonly GlassShape[], origin: { x: number; y: number }, look: GlassLook): void; resize(): void; drop(): void };

const MAX = 9;
const VERTEX = "#version 300 es\nin vec2 a;void main(){gl_Position=vec4(a,0.,1.);}";
const FRAGMENT = `#version 300 es
precision highp float;
uniform vec2 uSize; uniform float uDpr; uniform vec2 uOrigin; uniform int uCount;
uniform vec4 uRect[${MAX}];   // center, half size
uniform vec4 uShape[${MAX}];  // radius, melt, bevel
uniform vec4 uTint[${MAX}];
uniform vec4 uGlow; uniform float uDark; uniform float uOutline;
out vec4 o;
const vec2 LIGHT=vec2(-.45,-.893);

float box(vec2 p, vec2 b, float r){ r=min(r,min(b.x,b.y)); vec2 q=abs(p)-b+r; return min(max(q.x,q.y),0.)+length(max(q,0.))-r; }
float one(int i, vec2 p){ return box(p-uRect[i].xy,uRect[i].zw,uShape[i].x); }
float field(vec2 p){ float d=1e4; for(int i=0;i<uCount;i++){ float b=one(i,p), k=max(i==0?0.:uShape[i].y,.01), h=max(k-abs(d-b),0.)/k; d=min(d,b)-h*h*k*.25; } return d; }
float field(vec2 p, out vec4 tint, out float bevel){ float d=1e4; tint=vec4(1.); bevel=16.;
  for(int i=0;i<uCount;i++){ float b=one(i,p), k=max(i==0?0.:uShape[i].y,.01), h=max(k-abs(d-b),0.)/k, m=i==0?0.:clamp(.5+.5*(b-d)/k,0.,1.);
    tint=mix(uTint[i],tint,m); bevel=mix(uShape[i].z,bevel,m); d=min(d,b)-h*h*k*.25; }
  return d; }

void main(){
  vec2 p=vec2(gl_FragCoord.x,uSize.y*uDpr-gl_FragCoord.y)/uDpr-uOrigin;
  vec4 tint; float bevel; float d=field(p,tint,bevel);
  if(d>30.){ o=vec4(0.); return; }
  float cover=clamp(.5-d*uDpr,0.,1.);
  vec4 c=vec4(0.);
  if(cover<1.){
    float far=max(field(p-vec2(0.,6.)),0.);
    float s=mix(.26,.32,uDark)*exp(-far*far/98.)+mix(.14,.2,uDark)*exp(-max(d,0.)/2.4);
    s*=smoothstep(24.,12.,d);
    vec3 shade=mix(vec3(.12,.06,.13),uGlow.rgb*.5,uGlow.a*.6);
    s=clamp(s+uGlow.a*.22*exp(-max(d,0.)/8.)*smoothstep(24.,12.,d),0.,1.);
    c=vec4(shade*s,s);
  }
  if(cover>0.){
    float s=max(-d,0.), t=clamp(s/bevel,0.,1.), rim=1.-t, a=0.;
    // Only the edge has a slope to work out; most of a panel is flat.
    if(rim>0.){ float e=.75; vec2 n=vec2(field(p+vec2(e,0.))-field(p-vec2(e,0.)),field(p+vec2(0.,e))-field(p-vec2(0.,e))); a=dot(n/max(length(n),.001),LIGHT); }
    float alpha=mix(tint.a,min(1.,tint.a+.3),rim*rim);
    vec3 body=tint.rgb*mix(1.,mix(.94,1.25,uDark),max(-a,0.)*rim);
    body=mix(body,uGlow.rgb,uGlow.a*rim*rim*.7);
    vec4 g=vec4(body*alpha,alpha);
    // Light lies broad on the lit bevel, leaks out again low on the far side, and draws the edge.
    float lit=pow(rim,2.6)*max(a,0.)*mix(.55,.26,uDark)+pow(rim,2.)*max(-a,0.)*mix(.34,.16,uDark);
    float line=smoothstep(1.7,.35,s)*(.30+.70*pow(abs(a),1.4))*mix(.95,.62,uDark);
    float w=clamp(lit+line,0.,1.);
    g=vec4(w)+g*(1.-w);
    if(uOutline>.5){ float edge=smoothstep(2.,1.,s); vec3 ink=mix(vec3(.14,.10,.14),vec3(1.),uDark); g=mix(g,vec4(ink,1.),edge); }
    c=g*cover+c*(1.-cover);
  }
  o=c;
}`;

function program(gl: WebGL2RenderingContext) {
  const made = gl.createProgram()!;
  for (const [kind, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const shader = gl.createShader(kind)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? "The glass could not be drawn.");
    gl.attachShader(made, shader);
  }
  gl.bindAttribLocation(made, 0, "a");
  gl.linkProgram(made);
  if (!gl.getProgramParameter(made, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(made) ?? "The glass could not be drawn.");
  return made;
}

/** One triangle over the whole canvas, painted by `program`. */
function coverWith(gl: WebGL2RenderingContext, program: WebGLProgram) {
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.useProgram(program);
  gl.enable(gl.SCISSOR_TEST);
}

/** Null where there is no WebGL. `lost` is told when the graphics driver takes it away. */
export function createGlass(canvas: HTMLCanvasElement, lost: () => void): Glass | null {
  const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, powerPreference: "low-power" });
  if (!gl) return null;
  const made = program(gl);
  const at = (name: string) => gl.getUniformLocation(made, name);
  const uniforms = { size: at("uSize"), dpr: at("uDpr"), origin: at("uOrigin"), count: at("uCount"), rect: at("uRect"), shape: at("uShape"), tint: at("uTint"), glow: at("uGlow"), dark: at("uDark"), outline: at("uOutline") };
  coverWith(gl, made);
  const rect = new Float32Array(MAX * 4), shape = new Float32Array(MAX * 4), tint = new Float32Array(MAX * 4);
  let gone = false, dpr = 1;
  const onLost = (event: Event) => {
    event.preventDefault();
    gone = true;
    lost();
  };
  canvas.addEventListener("webglcontextlost", onLost);
  const resize = () => {
    dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
    const width = Math.round(window.innerWidth * dpr), height = Math.round(window.innerHeight * dpr);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    gl.viewport(0, 0, width, height);
  };
  resize();
  return {
    resize,
    draw(shapes, origin, look) {
      if (gone) return;
      const count = Math.min(MAX, shapes.length);
      gl.scissor(0, 0, canvas.width, canvas.height);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (!count) return;
      // Nothing is drawn further from the glass than its shadow reaches.
      const reach = 32;
      let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
      for (let i = 0; i < count; i++) {
        const s = shapes[i];
        rect.set([s.x, s.y, s.w / 2, s.h / 2], i * 4);
        shape.set([s.r, s.melt, s.bevel, 0], i * 4);
        tint.set(s.tint, i * 4);
        left = Math.min(left, s.x - s.w / 2);
        right = Math.max(right, s.x + s.w / 2);
        top = Math.min(top, s.y - s.h / 2);
        bottom = Math.max(bottom, s.y + s.h / 2);
      }
      const px = (v: number) => Math.round(v * dpr);
      gl.scissor(px(left + origin.x - reach), canvas.height - px(bottom + origin.y + reach), px(right - left + 2 * reach), px(bottom - top + 2 * reach));
      gl.uniform2f(uniforms.size, window.innerWidth, window.innerHeight);
      gl.uniform1f(uniforms.dpr, dpr);
      gl.uniform2f(uniforms.origin, origin.x, origin.y);
      gl.uniform1i(uniforms.count, count);
      gl.uniform4fv(uniforms.rect, rect);
      gl.uniform4fv(uniforms.shape, shape);
      gl.uniform4fv(uniforms.tint, tint);
      gl.uniform4f(uniforms.glow, look.glow[0], look.glow[1], look.glow[2], look.glowAmount);
      gl.uniform1f(uniforms.dark, look.dark ? 1 : 0);
      gl.uniform1f(uniforms.outline, look.outline ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    drop() {
      canvas.removeEventListener("webglcontextlost", onLost);
      gone = true;
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}
