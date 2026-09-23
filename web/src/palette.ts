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
