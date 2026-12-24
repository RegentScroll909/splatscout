/**
 * How the splat pages draw: SplatStation's viewer and building map, and the club site's view page.
 * Keep station/web/render.js and app/js/render.js identical (node tools/check.mjs compares them). This file imports
 * nothing, so the check can load it too. Why it is done this way, with measurements: README, "How the splats are drawn".
 */

// Focal length of the photos Brush trains on, in pixels: a Pixel's AR photos, 1920 across, 70° wide.
const PHOTO_FOCAL = 1388;

/** Phones, tablets and computers with little memory. &render=fast and &render=quality override the guess. */
const isLight = ({ mode, touch, memory }) => mode === 'fast' || (mode !== 'quality' && (!!touch || (memory > 0 && memory <= 4)));

/**
 * Options for the SparkRenderer. It allocates its buffers at the start, so choose them before the first splat loads.
 * @param {{mode?: string|null, touch?: boolean, memory?: number, multiple?: boolean}} device `multiple`: several scans
 *   at once, stored compactly to save memory
 */
export function splatSettings({ multiple = false, ...device }) {
  return {
    preBlurAmount: 0.3, blurAmount: 0, // Brush's blur: 0.3 px² on every splat, opacity unchanged
    maxStdDev: 3.33, minAlpha: 1 / 255, // each splat out to where Brush stops drawing it
    maxPixelRadius: 2048,
    enableLod: false, // every splat
    clipXY: 3, // a wide splat can cover part of a visible wall from well outside the screen
    sortRadial: false, // by depth, which tuneSpark mixes with distance
    accumExtSplats: !isLight(device) && !multiple, // full precision while drawing
  };
}

// Two lines of Spark 2.4.0's shaders: where a splat's shape on screen begins, and its place in the drawing order.
const SHAPE = 'vec2 scaledRenderSize = renderSize * focalAdjustment;';
const ORDER = /metric = dot\(center, (\w+)\) \+ bias;/;

const FACING = `if (!isOrthographic) {
        // The splat's spread across the line of sight, along two axes u and v of the plane that faces the viewer.
        float r2 = dot(viewCenter, viewCenter);
        vec3 n = viewCenter * inversesqrt(r2);
        vec3 u = normalize(abs(n.y) < 0.9 ? vec3(-n.z, 0.0, n.x) : vec3(0.0, n.z, -n.y));
        vec3 v = cross(n, u);
        vec3 cu = cov3D * u, cv = cov3D * v;
        // One pixel² of this view and of the photos, as large as they are at the splat. Brush's blur belongs to the
        // photos' pixels; a view with coarser pixels also averages over its own (a box, 1/12 of its width²).
        float focalPx = 0.5 * renderSize.y * focalAdjustment * projectionMatrix[1][1];
        float px = r2 / (focalPx * focalPx), photoPx = r2 / ${(PHOTO_FOCAL ** 2).toFixed(1)};
        float a = dot(u, cu) + preBlurAmount * photoPx, d = dot(v, cv) + preBlurAmount * photoPx, b = dot(u, cv);
        float sharp = a * d - b * b, box = max(0.0, px - photoPx) / 12.0;
        a += box;
        d += box;
        float det = a * d - b * b;
        rgba.a *= sqrt(max(0.0, sharp / det));
        if (rgba.a < minAlpha) {
            return;
        }
        vRgba.a = rgba.a;
        // A faint splat ends sooner: the same picture with less to fill.
        if (rgba.a <= 1.0) {
            adjustedStdDev = min(adjustedStdDev, sqrt(2.0 * log(max(1.0, rgba.a / minAlpha))));
            vSplatUv = position.xy * adjustedStdDev;
        }
        // Its long and short axis, then the corner of its quad in space.
        float mean = 0.5 * (a + d), diff = 0.5 * (a - d), delta = sqrt(diff * diff + b * b), big = mean + delta;
        vec2 axis = diff >= 0.0 ? vec2(delta + diff, b) : vec2(b, delta - diff);
        axis = delta > 0.0 ? normalize(axis) : vec2(1.0, 0.0);
        vec2 corner = position.x * axis * sqrt(big) + position.y * vec2(axis.y, -axis.x) * sqrt(max(0.0, det / big));
        corner *= adjustedStdDev;
        gl_Position = projectionMatrix * vec4(viewCenter + corner.x * u + corner.y * v, 1.0);
        vNdc = gl_Position.xyz / gl_Position.w;
        #include <logdepthbuf_vertex>
        return;
    }
    `;

/**
 * Two changes to how Spark draws, for looking around freely. Call it before the first splat loads.
 *
 * Shape: each splat lies on a plane that faces the viewer, instead of being flattened onto the screen. Spark flattens
 * as Brush does, which holds within the photos' own frame (35° high). These pages show 50° and 70°: there, a big splat
 * off to the side smears across the middle as haze, or is cut to Spark's size limit and leaves a stain. Facing the
 * viewer it covers the same directions wherever the camera points.
 *
 * Order: half way between depth, as Brush sorts, and distance, which doesn't change when you turn. Depth alone is
 * right only for a camera pointing the way the photo did, and shifts the picture on every turn.
 * @param {import('@sparkjsdev/spark').SparkRenderer} spark
 * @param {typeof import('@sparkjsdev/spark').SplatAccumulator} SplatAccumulator
 * @returns {boolean} false if this Spark's vertex shader is another one: then the shapes stay Spark's own. (If only
 *   the sorting line is, splats are drawn by distance.)
 */
export function tuneSpark(spark, SplatAccumulator) {
  const changed = (what) => console.warn(`Spark’s shader has changed: splats keep its own ${what} (render.js)`);
  const programs = SplatAccumulator.generatorProgram, add = programs.set;
  programs.set = function (splats, program) {
    if (ORDER.test(program.shader)) program.shader = program.shader.replace(ORDER, 'metric = 0.5 * (dot(center, $1) + length(center)) + bias;');
    else {
      spark.sortRadial = true;
      changed('order');
    }
    return add.call(this, splats, program);
  };
  const { material } = spark;
  if (material.vertexShader.split(SHAPE).length !== 2) {
    changed('shapes');
    return false;
  }
  material.vertexShader = material.vertexShader.replace(SHAPE, FACING + SHAPE);
  material.needsUpdate = true;
  return true;
}

/**
 * Draw in finer colours than the screen's 8 bits, then copy the finished picture to the canvas. Dozens of faint splats
 * lie over every pixel of a wall; blended in 8 bits each of them is rounded, and a plain wall comes out mottled.
 * Computers use half floats, phones 10 bits (as much memory as the canvas); &render=fast draws straight to the canvas.
 * Nothing in the scene may need a depth buffer.
 * @returns {(scene: import('three').Scene, camera: import('three').Camera) => void} call it instead of renderer.render
 */
export function finePicture(THREE, renderer, device) {
  if (device.mode === 'fast') return (scene, camera) => renderer.render(scene, camera);
  const half = !isLight(device) && ['EXT_color_buffer_float', 'EXT_color_buffer_half_float'].some((x) => renderer.extensions.has(x));
  const picture = new THREE.WebGLRenderTarget(1, 1, {
    format: THREE.RGBAFormat, colorSpace: THREE.SRGBColorSpace, depthBuffer: false,
    minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false,
    // three has no constant for 10 bits a colour, but passes WebGL's own name on.
    ...(half ? { type: THREE.HalfFloatType } : { type: 'UNSIGNED_INT_2_10_10_10_REV', internalFormat: 'RGB10_A2' }),
  });
  picture.isXRRenderTarget = true; // so three and Spark write the colours they would write to the canvas
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
    uniforms: { picture: { value: picture.texture } },
    vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
    // Half a step of noise at most, so a smooth wall doesn't show bands where one 8-bit step meets the next.
    fragmentShader: `uniform sampler2D picture;
      void main() {
        float noise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5;
        gl_FragColor = vec4(texelFetch(picture, ivec2(gl_FragCoord.xy), 0).rgb + noise / 255.0, 1.0);
      }`,
    depthTest: false, depthWrite: false,
  }));
  quad.frustumCulled = false;
  const copy = new THREE.Scene().add(quad), flat = new THREE.Camera(), size = new THREE.Vector2();
  return (scene, camera) => {
    renderer.getDrawingBufferSize(size);
    if (!size.x || !size.y) return; // a hidden window
    if (picture.width !== size.x || picture.height !== size.y) picture.setSize(size.x, size.y);
    renderer.setRenderTarget(picture);
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    renderer.render(copy, flat);
  };
}
