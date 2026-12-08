import numpy as np

OFFSET_STRAIN = 0.002
MIN_POINTS = 20
MIN_ELASTIC_POINTS = 5
ELASTIC_FLOOR = 0.02
ELASTIC_CEILINGS = 0.5 * 0.8 ** np.arange(11)
SLOPE_TOLERANCE = 0.01


def fit_elastic_line(strain, stress, ultimate):
    wider = None
    for ceiling in ELASTIC_CEILINGS:
        window = (stress >= ELASTIC_FLOOR * ultimate) & (stress <= ceiling * ultimate)
        if window.sum() < MIN_ELASTIC_POINTS:
            break
        fit = np.polyfit(strain[window], stress[window], 1)
        if wider is not None and abs(fit[0] - wider[0][0]) <= SLOPE_TOLERANCE * abs(fit[0]):
            return wider
        wider = (fit, int(window.sum()))
    if wider is None:
        raise ValueError("Too few points below half of the peak stress to fit the elastic slope")
    raise ValueError("The start of the curve is not straight enough to fit an elastic slope")


def analyse(strain, stress):
    strain = np.asarray(strain, dtype=float)
    stress = np.asarray(stress, dtype=float)
    if strain.ndim != 1 or strain.shape != stress.shape:
        raise ValueError("Strain and stress must be lists of the same length")
    if len(strain) < MIN_POINTS:
        raise ValueError(f"The curve needs at least {MIN_POINTS} points")
    if not (np.isfinite(strain).all() and np.isfinite(stress).all()):
        raise ValueError("The curve contains values that are not finite numbers")
    if (np.diff(strain) <= 0).any():
        raise ValueError("Strain must increase from each point to the next")

    peak = int(stress.argmax())
    ultimate = float(stress[peak])
    if ultimate <= 0:
        raise ValueError("Stress never rises above zero")
    strain, stress = strain[: peak + 1], stress[: peak + 1]

    (modulus, intercept), elastic_points = fit_elastic_line(strain, stress, ultimate)
    if modulus <= 0:
        raise ValueError("The elastic part of the curve does not rise")

    gap = stress - (modulus * (strain - OFFSET_STRAIN) + intercept)
    below = np.flatnonzero(gap < 0)
    if len(below) == 0 or below[0] == 0:
        raise ValueError("The curve never crosses the 0.2% offset line before its peak, so it has no offset yield point")
    after = int(below[0])
    before = after - 1
    fraction = gap[before] / (gap[before] - gap[after])
    yield_strength = stress[before] + fraction * (stress[after] - stress[before])

    return {
        "youngs_modulus_gpa": round(float(modulus) / 1000, 1),
        "yield_strength_mpa": round(float(yield_strength), 1),
        "ultimate_tensile_strength_mpa": round(ultimate, 1),
        "elastic_points": elastic_points,
    }
