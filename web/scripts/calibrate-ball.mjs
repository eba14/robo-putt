// Headless ball-physics calibration -- Rapier runs fine in plain Node, no
// browser needed, mirroring tests/test_golf.py's TestPuttPhysics
// (_roll_and_measure) methodology from the Python version: roll the ball
// at a range of speeds, measure where it actually stops, confirm walls
// give a real rebound rather than a dead stop. Run with:
//   node scripts/calibrate-ball.mjs
import RAPIER from '@dimforge/rapier3d-compat';

await RAPIER.init();

const BALL_RADIUS = 0.02;
const STOP_SPEED = 0.03; // matches game.py's STOP_SPEED
const DT = 1 / 240;

function makeWorld() {
  const world = new RAPIER.World({ x: 0, y: -9.8, z: 0 });
  world.timestep = DT;
  const groundBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  world.createCollider(RAPIER.ColliderDesc.cuboid(50, 0.01, 50).setFriction(0.3).setRestitution(0.1), groundBody);
  return world;
}

function spawnBall(world, friction, restitution, linearDamping) {
  const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
    .setTranslation(0, BALL_RADIUS, 0)
    .setLinearDamping(linearDamping)
    .setCcdEnabled(true);
  const body = world.createRigidBody(bodyDesc);
  world.createCollider(
    RAPIER.ColliderDesc.ball(BALL_RADIUS).setFriction(friction).setRestitution(restitution).setDensity(1.2),
    body,
  );
  return body;
}

function speed(body) {
  const v = body.linvel();
  return Math.hypot(v.x, v.z);
}

function rollAndMeasure(launchSpeed, { friction, restitution, linearDamping }) {
  const world = makeWorld();
  const body = spawnBall(world, friction, restitution, linearDamping);
  body.setLinvel({ x: launchSpeed, y: 0, z: 0 }, true);
  let steps = 0;
  const maxSteps = 3000;
  while (steps < maxSteps) {
    world.step();
    steps++;
    if (speed(body) < STOP_SPEED && steps > 20) break;
  }
  const pos = body.translation();
  return { distance: pos.x, steps, timedOut: steps >= maxSteps };
}

function headOnRebound(incidentSpeed, { friction, restitution, linearDamping }, wallDistance = 0.3) {
  // wallDistance matters a lot now that damping does most of the work:
  // too far and the ball has already bled off its speed before contact,
  // which would read as "no bounce" even with restitution working fine --
  // confirmed directly by tracing per-step velocity around a 1.0m-away
  // wall hit (an earlier version of this test) and finding the ball
  // arrived at ~0.02 m/s, nowhere near "incidentSpeed" by then. 0.3m is
  // closer to how near this game's actual obstacles sit to the ball
  // (see course/layout.py's obstacle "at" fractions -- often well under
  // halfway down a 2-5m lane).
  const world = makeWorld();
  const wallBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(wallDistance, 0.05, 0));
  world.createCollider(RAPIER.ColliderDesc.cuboid(0.02, 0.05, 1.0).setFriction(0.4).setRestitution(0.4), wallBody);
  const body = spawnBall(world, friction, restitution, linearDamping);
  body.setLinvel({ x: incidentSpeed, y: 0, z: 0 }, true);
  let hitWall = false;
  let maxRebound = 0;
  for (let i = 0; i < 400; i++) {
    world.step();
    const pos = body.translation();
    const v = body.linvel();
    if (pos.x > wallDistance - 0.05) hitWall = true;
    if (hitWall && v.x < 0) maxRebound = Math.max(maxRebound, -v.x);
  }
  return maxRebound;
}

function run(params, label) {
  console.log(`\n--- ${label} ---`, params);
  console.log('speed -> distance (steps, timedOut)');
  for (const s of [0.5, 1.0, 2.0, 3.0, 4.0, 5.0]) {
    const { distance, steps, timedOut } = rollAndMeasure(s, params);
    console.log(`  ${s.toFixed(2)} -> ${distance.toFixed(4)}m  (${steps} steps${timedOut ? ', TIMED OUT' : ''})`);
  }
  const gentle = headOnRebound(1.0, params);
  const hard = headOnRebound(3.5, params);
  console.log(`wall rebound (0.3m away): gentle(1.0)=${gentle.toFixed(3)}  hard(3.5)=${hard.toFixed(3)}  ratio(hard/3.5)=${(hard / 3.5).toFixed(3)}`);
}

const CANDIDATE = { friction: 0.3, restitution: 0.7, linearDamping: 1.5 };
run(CANDIDATE, 'linearDamping=1.5 (candidate)');

// Sink check -- mirrors TestPuttPhysics.test_straight_full_power_putt_at_
// measured_distance_sinks: place the hole exactly where a shot actually
// stops, confirm isSunk (same distance+speed check as ball.ts) would have
// triggered before that, i.e. the ball is never so fast when it crosses
// the cup that a well-aimed shot skips over it.
{
  const testSpeed = 2.0;
  const { distance } = rollAndMeasure(testSpeed, CANDIDATE);
  const world = makeWorld();
  const body = spawnBall(world, CANDIDATE.friction, CANDIDATE.restitution, CANDIDATE.linearDamping);
  body.setLinvel({ x: testSpeed, y: 0, z: 0 }, true);
  const holeRadius = 0.06;
  let sunk = false;
  for (let i = 0; i < 3000; i++) {
    world.step();
    const pos = body.translation();
    const spd = speed(body);
    if (Math.abs(pos.x - distance) < holeRadius && spd < 1.5) {
      sunk = true;
      break;
    }
    if (spd < STOP_SPEED && i > 20) break;
  }
  console.log(`\nsink check: hole placed at measured stop distance (${distance.toFixed(3)}m) -> ${sunk ? 'SUNK' : 'missed'}`);
}

// Power-to-speed table for ball.ts's powerToDistance/powerToSpeed (M4) --
// same shape/purpose as ball.py's _SPEED_TO_DISTANCE, freshly measured
// against Rapier's own solver rather than reusing Python's Bullet-tuned
// entries. A fine sweep from a genuinely gentle tap up through enough to
// clear hole 1 (2.2m) with real margin.
{
  console.log('\n--- power-to-speed table (for ball.ts) ---');
  const speeds = [0.15, 0.25, 0.4, 0.6, 0.8, 1.0, 1.3, 1.6, 2.0, 2.4, 2.8, 3.2, 3.6, 4.0, 4.5, 5.0];
  const rows = speeds.map((s) => ({ s, d: rollAndMeasure(s, CANDIDATE).distance }));
  for (const { s, d } of rows) {
    console.log(`  (${s.toFixed(2)}, ${d.toFixed(4)}),`);
  }
}
