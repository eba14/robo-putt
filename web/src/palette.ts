/**
 * Shared color palette for course geometry -- direct port of
 * robo_putt/course/palette.py's named colors (hex here instead of Python's
 * 0-1 RGBA lists) so course.ts/hazards.ts draw from one coherent,
 * desaturated set instead of scattered inline literals.
 */
export const WOOD_RAIL = 0x806645; // perimeter/obstacle walls, corner posts
export const TEE_GREEN = 0x2a572a; // tee box -- distinct, darker green from fairway/cup
export const CUP_SURROUND_GREEN = 0x386b33;
// A clean off-white (not pure 0xffffff, which blows out under the
// scene's tone mapping) -- direct user request for a white cup interior
// instead of black.
export const CUP_WHITE = 0xf2f0e8;
export const FLAGPOLE_WHITE = 0xd9d6cc;
export const FLAG_RED = 0xbf2e29;

export const ISLAND_ROCK = 0x7a6b4d;
export const SAND_TAN = 0xc7b37a;
export const RAMP_STONE = 0x8e8c7a;
export const WINDMILL_POST_GRAY = 0x808080;
export const WINDMILL_BLADE_RED = 0xcc4740;

export const WATER_BLUE = 0x2f9bc9; // a bright tropical turquoise, not a dark navy
export const SHORE_ROCK = 0x706654;
export const CLIFF_EARTH = 0x8a6a44; // the sloped mound face a water hole's green sits on -- see hazards.ts's spawnIslandMound
// A dark chocolate-brown curb ringing a water hole's own green, distinct
// from the lighter WOOD_RAIL walls -- direct user request that grass
// never sit directly adjacent to water; see hazards.ts's spawnIslandMound.
export const WATER_BARRIER_BROWN = 0x3d2817;

// A caution yellow, deliberately distinct from every other course color --
// the one obstacle that actually MOVES on its own schedule (hazards.ts's
// spawnGate) should read as "this one's different" at a glance, the same
// way real barrier-gate hardware uses yellow/black rather than blending
// into the surroundings.
export const GATE_CAUTION_YELLOW = 0xd9a520;

// A real, confirmed root cause found only after a long chain of perimeter-
// wall geometry investigations kept turning up clean: the default/
// unshaped course obstacle (hazards.ts's spawnObstacle, "a cross-lane
// bank-shot wall") used the EXACT same WOOD_RAIL color as the real
// perimeter barrier it stands apart from -- a short, free-standing wall
// placed deliberately out in the middle of the fairway (Bank Shot's own
// gameplay mechanic: putt the ball off it) is supposed to look like
// that, but with zero color distinction from the boundary rails, it
// reads as a broken, disconnected piece of the perimeter instead,
// however correctly it's actually built and positioned. A terracotta
// clay tone, warm but clearly distinct from both WOOD_RAIL and the
// gate's own caution yellow (already reserved for "the one that moves"),
// marks this one as "a deliberate thing to bank off of," the same
// at-a-glance-different principle GATE_CAUTION_YELLOW was added for.
export const BANK_WALL_TERRACOTTA = 0xb5542a;

// A real, confirmed object-class confusion, direct user feedback ("we need
// to be distinct about our objects"): the slider (hazards.ts's spawnSlider,
// a barrier that sweeps side-to-side across the lane) used to share this
// exact WALL_OBSTACLE_MATERIAL/BANK_WALL_TERRACOTTA tone with the plain
// static bank-shot wall -- two obstacles with completely different
// behavior (one never moves, the other continuously sweeps) reading as
// the same object at a glance. A cool, saturated blue -- distinct from the
// gate's caution yellow, the bank wall's terracotta, AND the water
// shader's own WATER_BLUE (a lighter, more turquoise tone, so this never
// reads as "a piece of water") -- marks a slider as its own category.
export const SLIDER_BLUE = 0x2f5fd6;

// A pale, breezy cyan-white for the wind zone -- direct user request,
// "especially for a hole like Balancing Act." Deliberately light/airy
// (not a saturated hazard color like sand's tan or the gate's caution
// yellow) since wind isn't a thing you can bump into, just a zone that
// nudges the ball -- the pale tint plus its own chevron streaks (see
// hazards.ts's spawnWind) read as "a current of air moving through here,"
// not another solid obstacle.
export const WIND_ZONE_CYAN = 0xcdeef0;

// Two alternating wedge colors for the turntable -- direct user request,
// "a small rotating turntable section." A flat, single-color disc
// spinning in place is nearly impossible to read as moving at a glance
// (no visual landmark to track); alternating pie-wedge colors (the same
// reason a literal lazy-susan or roulette wheel is never one solid
// color) make the rotation itself legible.
export const TURNTABLE_WEDGE_A = 0xd9a520; // reuses the gate's own caution-yellow tone -- "a moving part," same family
export const TURNTABLE_WEDGE_B = 0x8e7a3a; // a darker, muted companion tone for the alternating wedge
