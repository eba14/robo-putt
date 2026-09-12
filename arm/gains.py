# KUKA IIWA joints get progressively less massive load from joint 0 (base) to 6 (wrist).
# kp/kd tuned empirically via single-joint isolation testing.
# derivative_filter_tau smooths the D term; None/omitted means unfiltered
# (fine for heavy joints where one-step delay is negligible relative to their inertia).
# Joint 6 has tiny link mass (~0.3 kg, inertia ~0.0006 kg*m^2) and showed a
# growing, sign-alternating velocity oscillation with an unfiltered derivative
# term -- classic discrete-time delay instability for a light/fast joint.
JOINT_GAINS = {
    0: dict(kp=300.0, ki=0.0, kd=20.0, derivative_filter_tau=None),
    1: dict(kp=300.0, ki=0.0, kd=35.0, derivative_filter_tau=None),
    2: dict(kp=200.0, ki=0.0, kd=12.0, derivative_filter_tau=None),
    3: dict(kp=200.0, ki=0.0, kd=12.0, derivative_filter_tau=None),
    4: dict(kp=80.0,  ki=0.0, kd=5.0,  derivative_filter_tau=None),
    5: dict(kp=50.0,  ki=0.0, kd=3.0,  derivative_filter_tau=None),
    6: dict(kp=0.01,  ki=0.0, kd=0.01, derivative_filter_tau=0.02),
}