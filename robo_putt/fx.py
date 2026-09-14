"""Small visual "juice" helpers for Robo-Putt: impact/bank/sink bursts and
the ball's motion trail, all built on PyBullet's own `addUserDebugLine`
auto-expiry (its `lifeTime` parameter) rather than any manual bookkeeping
or removal loop -- a burst or trail segment is genuinely fire-and-forget,
same spirit as the aim/power 3D debug lines already in game.py, just
shorter-lived and not tracked by id afterward.
"""
import random

import pybullet as p


def spawn_burst(position, color, count=8, radius=0.05, lifeTime=0.25, lineWidth=2):
    """A handful of short lines radiating from `position` in random
    directions -- reads as a spark/pop at impact, a bank off a wall, or
    (with a bigger count/radius) a sink celebration. Nothing about this
    needs to be removed later: PyBullet expires each line on its own after
    `lifeTime` seconds."""
    for _ in range(count):
        direction = [random.uniform(-1, 1), random.uniform(-1, 1), random.uniform(0.2, 1)]
        norm = sum(d * d for d in direction) ** 0.5
        direction = [d / norm for d in direction]
        end = [position[i] + direction[i] * radius for i in range(3)]
        p.addUserDebugLine(position, end, color, lineWidth=lineWidth, lifeTime=lifeTime)


def maybe_emit_trail(ballId, lastSample, dt, color=(1.0, 1.0, 1.0), minInterval=0.03, lifeTime=0.35):
    """Called once per settle-loop step: samples the ball's position at
    most once every `minInterval` real seconds (not every 1/240s physics
    step -- that would spam far more short-lived lines than the trail
    effect needs) and draws one auto-expiring segment from the last
    sample to the current position. `lastSample` is a small dict
    ({"pos": ..., "elapsed": ...}) the caller keeps and passes back in
    each step, so this function itself holds no state between calls.
    Returns the updated sample dict."""
    lastSample["elapsed"] += dt
    if lastSample["elapsed"] < minInterval:
        return lastSample
    pos, _ = p.getBasePositionAndOrientation(ballId)
    if lastSample["pos"] is not None:
        p.addUserDebugLine(lastSample["pos"], pos, color, lineWidth=2, lifeTime=lifeTime)
    lastSample["pos"] = pos
    lastSample["elapsed"] = 0.0
    return lastSample
