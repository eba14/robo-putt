import math

class PIDController:
    def __init__(self, kp, ki, kd, integral_limit=None, output_limit=None, derivative_filter_tau=None):
        self.kp = kp
        self.ki = ki
        self.kd = kd
        self.integral = 0
        self.previous_measurement = None  # tracks current position, not error
        self.integral_limit = integral_limit          # prevents windup
        self.output_limit = output_limit               # clamps to actuator torque limit
        self.derivative_filter_tau = derivative_filter_tau  # low-pass time constant for D term
        self.filtered_derivative = 0.0

    @staticmethod
    def _wrap_to_pi(angle):
        # Wraps an angle (radians) into [-pi, pi], so error across the
        # +-pi boundary is computed as the short way around, not the long way.
        return (angle + math.pi) % (2 * math.pi) - math.pi

    def compute(self, target, current, dt):
        error = self._wrap_to_pi(target - current)

        self.integral += error * dt
        if self.integral_limit is not None:
            self.integral = max(-self.integral_limit, min(self.integral_limit, self.integral))

        # Derivative-on-measurement: differentiate the actual position, not
        # the error, to avoid derivative kick on setpoint changes.
        if self.previous_measurement is None:
            raw_derivative = 0.0
        else:
            raw_derivative = -(current - self.previous_measurement) / dt if dt > 0 else 0.0

        # Low-pass filter the derivative term. Without this, a light/fast
        # joint (small inertia) can turn the one-step delay in a raw finite-
        # difference velocity estimate into a growing oscillation: measured
        # here as velocity roughly tripling and flipping sign every step on
        # joint 6 (inertia ~0.0006 kg*m^2) with an unfiltered derivative.
        # alpha -> 1 means no filtering (raw), alpha -> 0 means heavy smoothing.
        if self.derivative_filter_tau is not None and self.derivative_filter_tau > 0:
            alpha = dt / (self.derivative_filter_tau + dt)
        else:
            alpha = 1.0
        self.filtered_derivative += alpha * (raw_derivative - self.filtered_derivative)

        output = (self.kp * error) + (self.ki * self.integral) + (self.kd * self.filtered_derivative)

        if self.output_limit is not None:
            output = max(-self.output_limit, min(self.output_limit, output))

        self.previous_measurement = current
        return output