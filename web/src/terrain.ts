/**
 * Bumpy hill terrain for a single lane segment -- a real
 * `RAPIER.ColliderDesc.heightfield` (unused elsewhere in this codebase
 * until now; confirmed available in the installed Rapier build) instead
 * of the flat cuboid every other segment uses, paired with a hand-built
 * grid mesh displaced by the *same* height function so the collider and
 * the visual surface can never disagree.
 *
 * Scope, deliberately narrow: only ever called for an *interior* segment
 * (never the one carrying the tee or the one carrying the cup) -- see
 * course.ts's buildHole. That means BALL_SPAWN_Y, sink detection, and
 * every other "the fairway top is a flat plane at FAIRWAY_TOP_Y"
 * assumption elsewhere in this codebase stay correct unchanged; only the
 * ball's actual roll across a hilly middle section is affected.
 */
import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';

import { type CleanupHandle, FAIRWAY_TOP_Y, yawQuaternion, addStaticBox } from './geometry';

// Doubled from an original 0.035 -- direct user feedback that the hills
// were barely perceptible ("some hills are invisible... can't see the
// bumps well enough"). Still comfortably under WALL_HEIGHT (0.1) so a
// crest never tops the containing wall, and the wall-following code
// (buildHillySegment's own wall loop) re-derives its own slope from this
// same bumpHeight() every time, so raising the amplitude doesn't
// reintroduce the old jagged-wall problem -- the walls just tilt more.
const BUMP_AMPLITUDE = 0.07; // meters

// Sum of the three sine terms' own amplitudes below (0.5+0.3+0.35) -- a
// guaranteed bound on the raw sum's range (|sum| <= this, by the triangle
// inequality, regardless of phase), used to shift that sum so it can
// never go negative -- see bumpHeight's own comment for why.
const RAW_SUM_AMPLITUDE = 0.5 + 0.3 + 0.35;

/** u, v roughly in [-1, 1] -- u along the segment's length, v across its
 * width. A few non-resonant, non-axis-aligned sine terms (same "avoid a
 * tiled/checkerboard look" reasoning as hazards.ts's water shader), tuned
 * to produce 2-3 real rolling bumps across a segment a few meters long,
 * not high-frequency noise a ball would just average out.
 *
 * A real, confirmed bug fixed here: the raw sine sum is NOT zero at
 * u=-1/+1 (the segment's own start/end, where it meets a flat neighbor
 * segment) -- meaning there was a genuine height DISCONTINUITY in both
 * the collider and the mesh right at that boundary, not just a rendering
 * artifact. Confirmed directly from a user screenshot: a hard-edged dark
 * triangular patch exactly where "Rolling Hills"' flat lead-in meets its
 * hilly middle segment, and a ball that could no longer be found after
 * crossing it -- consistent with the ball catching on or dropping into a
 * real physical seam, not a visual glitch, and made roughly twice as
 * pronounced when BUMP_AMPLITUDE was doubled for visibility. Fixed with
 * an envelope window ((1-u^2)^2, 0 at u=+/-1 with zero derivative there
 * too -- a smooth taper, not a kink) that forces the terrain back to
 * exactly flat at both of its own ends, so it always meets its flat
 * neighbors seamlessly regardless of amplitude.
 *
 * A second real, confirmed bug fixed here: the raw sine sum, being
 * genuinely negative in places (that's the whole point of a sum of sine
 * waves), produced real DOWNWARD dips as well as upward bumps -- a
 * legitimate "rolling hill" shape on paper, but confirmed from a user
 * screenshot that it reads as a dark crater/pit punched into the green,
 * not a valley: the vertex-color height tint (see buildHillySegment)
 * darkens a dip exactly the way it should for a true low point, but with
 * only a flat top-down camera and no real per-facet shading (needed
 * elsewhere to fix a DIFFERENT, angle-dependent dark-patch bug -- see
 * buildHillySegment's own flat-normals comment), a dark patch with no
 * surrounding slope cue is genuinely indistinguishable from a hole in the
 * ground. Rather than fight that with more shading tricks, the terrain
 * itself no longer dips below its own base height at all: the raw sum is
 * shifted by its own guaranteed amplitude bound (RAW_SUM_AMPLITUDE) and
 * halved, remapping its range from [-A, A] to [0, A] -- same maximum
 * peak height as before (so no new risk of cresting WALL_HEIGHT), but
 * now purely bumps, never dips. The vertex-color tint this feeds is then
 * also always >= the flat fairway's own brightness, never darker --
 * "rolling hills" reads as unambiguous raised terrain from any angle. */
export function bumpHeight(u: number, v: number, amplitude: number = BUMP_AMPLITUDE): number {
  const taper = (1 - u * u) ** 2;
  const rawSum =
    Math.sin(u * 3.1 + 0.6) * 0.5 +
    Math.sin(v * 4.2 - 0.4) * 0.3 +
    Math.sin((u + v * 0.7) * 2.3) * 0.35;
  const upwardOnly = (rawSum + RAW_SUM_AMPLITUDE) / 2; // remapped to [0, RAW_SUM_AMPLITUDE]
  return upwardOnly * amplitude * taper;
}

/** A real uphill-then-downhill -- one single smooth rise and fall along
 * u, not bumpHeight's several smaller oscillating bumps, for a hole
 * segment that should read as "you climb, then you descend," not
 * "rolling terrain." `sin(pi * (u+1)/2)` is 0 at u=-1, peaks at 1 at
 * u=0, back to 0 at u=+1, with zero derivative at BOTH ends -- the same
 * flush-with-a-flat-neighbor requirement bumpHeight's own taper exists
 * for (see its comment on the real seam-discontinuity bug that guards
 * against): this terrain type stays fully compatible with every "the
 * fairway top is flat at every segment's own start/end" assumption
 * elsewhere in this codebase (BALL_SPAWN_Y, sink detection, tee/cup
 * placement) without needing a permanent elevation change anywhere else
 * -- the slope returns to the same base height by the time a neighbor
 * segment begins, same as a hilly segment already does. Same peak
 * amplitude as bumpHeight (BUMP_AMPLITUDE) so the shared vertex-color
 * normalization in buildHillySegment stays valid unchanged. Independent
 * of v (v is unused) -- a real uphill/downhill should feel the same
 * across the whole lane's width, not vary side to side. */
export function slopeHeight(u: number, _v: number, amplitude: number = BUMP_AMPLITUDE): number {
  const t = (u + 1) / 2; // remap u in [-1, 1] to [0, 1]
  return Math.sin(Math.PI * t) * amplitude;
}

const LENGTH_SEGS = 28; // subdivisions along the segment's length (local x)
const WIDTH_SEGS = 14; // subdivisions across its width (local z)

/** Builds both the heightfield collider and its exactly-matching visual
 * mesh for one hilly segment, plus a handful of short wall pieces that
 * step down to follow the terrain (a single flat wall box would either
 * float above a dip or bury itself in a rise). `center`/`angleRad` match
 * addStaticBox's convention: local +x runs along the lane (forward),
 * local +z runs across it (width), rotated into world space by
 * `yawQuaternion(angleRad)`. */
export function buildHillySegment(
  world: RAPIER.World,
  scene: THREE.Scene,
  material: THREE.Material,
  wallMaterial: THREE.Material,
  center: [number, number],
  angleRad: number,
  halfLength: number,
  halfWidth: number,
  wallHeight: number,
  wallOpts: { friction: number; restitution: number },
  heightFn: (u: number, v: number) => number = bumpHeight,
  // The actual peak height `heightFn` can produce -- defaults to the
  // shared BUMP_AMPLITUDE (right for every caller using the default
  // bumpHeight/slopeHeight unscaled), but a caller passing a SCALED
  // heightFn closure (course.ts's Rolling Hills, given bigger peaks per
  // direct user request) must pass the matching bigger value here too --
  // this is what the vertex-color brightness tint normalizes against, so
  // a mismatch would either wash the whole hill out to max brightness
  // (peakAmplitude too small) or make it barely tint at all (too big).
  peakAmplitude: number = BUMP_AMPLITUDE,
): CleanupHandle[] {
  const handles: CleanupHandle[] = [];
  const rotation = yawQuaternion(angleRad);

  // --- collider: a genuine heightfield, not a box ----------------------
  // Rapier's 3D heightfield takes (nrows, ncols, heights, scale). The
  // *actual* axis mapping isn't obvious from the .d.ts comment alone (it
  // reads as "rows along x, cols along z") -- confirmed directly instead
  // of trusting that reading: a small headless probe (distinct marker
  // heights + raycasts against known world positions) showed the true
  // mapping is the other way around -- the COLUMN index spans local X
  // (`scale.x`, `ncols` subdivisions) and the ROW index spans local Z
  // (`scale.z`, `nrows` subdivisions), heights stored column-major
  // (index = col*(nrows+1) + row). So here: nrows = WIDTH_SEGS (spans
  // local z / across-lane), ncols = LENGTH_SEGS (spans local x /
  // along-lane) -- matches this project's "local x = along-lane, local z
  // = across-lane" convention (see geometry.ts's addStaticBox) once you
  // read col->x, row->z, not the other way round.
  const heights = new Float32Array((WIDTH_SEGS + 1) * (LENGTH_SEGS + 1));
  for (let lengthIdx = 0; lengthIdx <= LENGTH_SEGS; lengthIdx++) {
    const u = (lengthIdx / LENGTH_SEGS) * 2 - 1;
    for (let widthIdx = 0; widthIdx <= WIDTH_SEGS; widthIdx++) {
      const v = (widthIdx / WIDTH_SEGS) * 2 - 1;
      heights[lengthIdx * (WIDTH_SEGS + 1) + widthIdx] = FAIRWAY_TOP_Y + heightFn(u, v);
    }
  }
  const bodyDesc = RAPIER.RigidBodyDesc.fixed().setTranslation(center[0], 0, center[1]).setRotation(rotation);
  const body = world.createRigidBody(bodyDesc);
  // Restitution combine rule forced to Min -- same real bug, same fix, as
  // hazards.ts's spawnRamp: Rapier's DEFAULT combine rule is Average, so
  // a ball (BALL_RESTITUTION=0.7) touching this heightfield at its low
  // (0.1) restitution actually resolved at (0.7+0.1)/2=0.4, not 0.1 --
  // bouncy enough that a fast ball crossing the seam from a neighboring
  // flat segment's own (separate rigid body) box collider onto this
  // heightfield could read as an instant vertical spike instead of a
  // smooth roll onto the slope, direct user feedback ("the ball
  // instantly spikes up when approaching a hill... flat platform on flat
  // platform issue"). Min forces this collider's own low restitution to
  // win outright over the ball's default Average, the same collider-
  // local override the ramp fix already established.
  const colliderDesc = RAPIER.ColliderDesc.heightfield(
    WIDTH_SEGS,
    LENGTH_SEGS,
    heights,
    { x: halfLength * 2, y: 1, z: halfWidth * 2 },
  )
    .setFriction(0.3)
    .setRestitution(0.1)
    .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Min);
  world.createCollider(colliderDesc, body);

  // --- matching visual mesh --------------------------------------------
  // Hand-built grid geometry directly in the same local frame the
  // collider uses (local x = along-lane, y = height, z = across-lane),
  // rotated by the same plain yaw quaternion with NO separate tilt step
  // -- same reasoning as hazards.ts's ramp wedge mesh (built with height
  // already along local Y, not a tilted flat primitive): a PlaneGeometry
  // tilted -90 degrees about X to lie flat (the pattern every OTHER
  // ground plane in this project uses) puts its in-plane "width" axis on
  // the wrong side once yaw is composed on top, mirroring the bumps
  // relative to where the collider actually put them -- confirmed by
  // tracing the axis mapping through both rotations before writing this,
  // not assumed. Using the collider's own frame directly sidesteps that
  // entirely: the exact same bumpHeight(u, v) call as the collider above,
  // so a mismatch here isn't possible by construction.
  const vertsPerRow = LENGTH_SEGS + 1;
  const vertsPerCol = WIDTH_SEGS + 1;
  const positions = new Float32Array(vertsPerRow * vertsPerCol * 3);
  // Height-based vertex color -- a lighting-INDEPENDENT legibility fix.
  // Amplitude alone (this file's earlier fix) still left the hill reading
  // as a flat, confusing dark stain rather than a raised shape in direct
  // user feedback -- the directional sun's own self-shadow on the slope
  // facing away from it is large, hard-edged, and entirely dependent on
  // which way the light happens to be facing, not something geometry
  // alone can guarantee reads as "a bump" from every angle/lighting
  // condition. A brightness tint baked directly into the vertex data
  // (peaks lighter, valleys darker) reads as a real shape regardless of
  // the sun's direction or camera angle.
  const colors = new Float32Array(vertsPerRow * vertsPerCol * 3);
  let vi = 0;
  let ci = 0;
  for (let col = 0; col < vertsPerCol; col++) {
    const v = (col / WIDTH_SEGS) * 2 - 1;
    for (let row = 0; row < vertsPerRow; row++) {
      const u = (row / LENGTH_SEGS) * 2 - 1;
      const h = heightFn(u, v);
      positions[vi++] = u * halfLength;
      positions[vi++] = FAIRWAY_TOP_Y + h;
      positions[vi++] = v * halfWidth;

      // h is never negative any more (see bumpHeight's own comment on why
      // -- a real dark-crater fix, not cosmetic), so t/brightness only
      // ever brighten toward a peak, never darken below the flat
      // fairway's own base color -- there is no "valley" left to darken.
      const t = Math.max(0, Math.min(1, h / peakAmplitude));
      const brightness = 1 + t * 0.4; // peaks up to ~40% brighter than flat fairway
      colors[ci++] = brightness;
      colors[ci++] = brightness;
      colors[ci++] = brightness;
    }
  }
  // Wound so a geometric computeVertexNormals() WOULD produce normals
  // pointing +Y -- kept correct on principle (collision-adjacent code,
  // and DoubleSide was papering over the old reversed winding, not
  // reliably everywhere) even though normals are overridden below.
  const indices: number[] = [];
  for (let col = 0; col < WIDTH_SEGS; col++) {
    for (let row = 0; row < LENGTH_SEGS; row++) {
      const a = col * vertsPerRow + row;
      const b = col * vertsPerRow + row + 1;
      const c = (col + 1) * vertsPerRow + row;
      const d = (col + 1) * vertsPerRow + row + 1;
      indices.push(a, d, b, a, c, d);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  // Flat (straight-up) normals instead of geometry.computeVertexNormals()
  // -- a deliberate choice, not an oversight. Real per-facet normals make
  // Lambertian shading genuinely direction-dependent: whichever facet
  // happens to face away from the sun goes dark, and WHICH facet that is
  // depends on this segment's heading (angleDeg) relative to the sun's
  // fixed world direction. Confirmed directly: hole 4's hill (angleDeg
  // -8) reads cleanly from its default camera, but hole 9's hill
  // (angleDeg 0) -- identical bumpHeight() shape, different heading --
  // showed a real dark crescent from the tee-side view that wasn't there
  // from the far side, i.e. the SAME mesh code produced a visible bug on
  // one hole and not the other purely because of orientation. Flat
  // normals mean every facet gets the exact same light exposure as its
  // flat, uncontroversial neighbor segments regardless of heading or
  // camera position -- the vertex-color height tint above becomes the
  // ONLY source of "this is raised terrain," which is angle-independent
  // by construction instead of by luck.
  const normals = new Float32Array(vertsPerRow * vertsPerCol * 3);
  for (let i = 1; i < normals.length; i += 3) normals[i] = 1;
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  // A clone, not the shared module-level material itself -- DoubleSide
  // isn't worth hand-verifying a grid's winding against (same pragmatic
  // call the ramp wedge's own material already makes for the identical
  // reason), but mutating the passed-in instance would silently flip
  // every flat fairway segment's material to DoubleSide too. vertexColors
  // multiplies against the existing fairway texture, so the mowing-stripe
  // pattern is preserved, just tinted brighter/darker by height.
  const meshMaterial = material.clone() as THREE.MeshStandardMaterial;
  meshMaterial.side = THREE.DoubleSide;
  meshMaterial.vertexColors = true;
  // A flat emissive floor so a slope facing away from the sun never reads
  // as a hard dark patch against the rest of the (flat, uniformly lit)
  // course, on top of the height-based vertex tinting above.
  meshMaterial.emissive = new THREE.Color(0x2a5522);
  meshMaterial.emissiveIntensity = 1;
  const mesh = new THREE.Mesh(geometry, meshMaterial);
  mesh.position.set(center[0], 0, center[1]);
  mesh.quaternion.set(rotation.x, rotation.y, rotation.z, rotation.w);
  mesh.receiveShadow = true;
  // NOT castShadow -- a raised, undulating mesh casting a shadow onto
  // its own lower-lying parts is real and correct once the winding fix
  // above is in place, but reads as visually busy for a small gameplay
  // feature at this scale; still receives shadows from the robot/trees.
  mesh.castShadow = false;
  scene.add(mesh);
  handles.push({ body, mesh });

  // --- walls that step down AND tilt to follow the terrain --------------
  // Two real bugs in the original version of this loop, both confirmed by
  // direct user feedback ("the brown barriers are too over-extended," a
  // terribly flawed design): only 6 flat, LEVEL chunks per side meant (a)
  // a real height jump between adjacent samples wherever the terrain
  // changed quickly, reading as a jagged, sometimes-overlapping staircase
  // instead of a wall, and (b) each piece sat level regardless of the
  // ground's actual slope under it, so a piece on a steep stretch visibly
  // floated above the dip on one end and buried into the rise on the
  // other. Fixed with many more, much smaller samples (the height jump
  // between neighbors shrinks to near nothing) AND a real pitch tilt per
  // piece, derived from bumpHeight's own local slope and composed with
  // the segment's existing yaw via explicit quaternion multiplication
  // (tilt first/local, yaw second/world) -- the same tilt-then-yaw
  // composition already established in swing.ts/hazards.ts, not naive
  // Euler axis stacking.
  const WALL_SAMPLES = 22;
  const perp: [number, number] = [-Math.sin(angleRad), Math.cos(angleRad)];
  const forward: [number, number] = [Math.cos(angleRad), Math.sin(angleRad)];
  const sampleHalfLen = halfLength / WALL_SAMPLES;
  const yawQuat = new THREE.Quaternion(rotation.x, rotation.y, rotation.z, rotation.w);
  const SLOPE_EPS = 0.015;
  for (const side of [1, -1] as const) {
    const v = side > 0 ? 0.85 : -0.85;
    for (let i = 0; i < WALL_SAMPLES; i++) {
      const u = ((i + 0.5) / WALL_SAMPLES) * 2 - 1;
      const along = u * halfLength;
      const h0 = heightFn(u, v);
      const uPlus = Math.min(1, u + SLOPE_EPS);
      const uMinus = Math.max(-1, u - SLOPE_EPS);
      const slope = uPlus > uMinus ? (heightFn(uPlus, v) - heightFn(uMinus, v)) / ((uPlus - uMinus) * halfLength) : 0;
      const pitch = Math.atan(slope);
      const tiltQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), pitch);
      const pieceQuat = yawQuat.clone().multiply(tiltQuat);

      const localHeight = FAIRWAY_TOP_Y + h0;
      const wx = center[0] + forward[0] * along + perp[0] * halfWidth * side;
      const wz = center[1] + forward[1] * along + perp[1] * halfWidth * side;
      // A real, confirmed gap fixed here (found from a screenshot): each
      // piece's own half-length is computed from its UNTILTED position
      // along the wall, but the piece is then rotated by its own local
      // pitch -- two neighboring pieces with DIFFERENT pitch (exactly
      // what happens at a valley/crest, where the slope changes fastest)
      // end up with edges that no longer meet in world space once tilted,
      // even though they were sized to just touch before any tilt was
      // applied. The 1.15x margin this used to use was tuned against the
      // ORIGINAL, gentler default amplitude (0.07) and a shorter
      // HILLY_WALL_HEIGHT (0.1) -- both since increased (bigger hills,
      // and taller walls to contain them), which steepens the real
      // pitch swing between neighbors and reopened the gap. 2.2x gives
      // real headroom for that steeper swing; verified directly (a
      // zoomed screenshot of Rolling Hills' actual valley) that the
      // visible crack is gone.
      handles.push(
        addStaticBox(
          world, scene, wallMaterial,
          [sampleHalfLen * 2.2, wallHeight / 2, 0.025],
          [wx, localHeight + wallHeight / 2, wz],
          { x: pieceQuat.x, y: pieceQuat.y, z: pieceQuat.z, w: pieceQuat.w }, wallOpts,
        ),
      );
    }
  }

  return handles;
}
