import numpy as np
import pytest

from tensile import analyse


def ramberg_osgood(modulus, yield_strength, ultimate, exponent=25, points=400):
    stress = np.linspace(0, ultimate, points)
    strain = stress / modulus + 0.002 * (stress / yield_strength) ** exponent
    return strain, stress


def test_recovers_the_properties_the_curve_was_built_from():
    result = analyse(*ramberg_osgood(68_900, 276, 310))
    assert result["youngs_modulus_gpa"] == pytest.approx(68.9, rel=0.005)
    assert result["yield_strength_mpa"] == pytest.approx(276, rel=0.005)
    assert result["ultimate_tensile_strength_mpa"] == 310


def test_fits_only_the_straight_start_of_a_rounded_curve():
    result = analyse(*ramberg_osgood(193_000, 215, 505, exponent=6))
    assert result["youngs_modulus_gpa"] == pytest.approx(193, rel=0.02)
    assert result["yield_strength_mpa"] == pytest.approx(215, rel=0.02)


def test_ignores_the_curve_after_the_peak():
    strain, stress = ramberg_osgood(200_000, 310, 565)
    necking_strain = strain[-1] + np.linspace(0.005, 0.05, 30)
    necking_stress = np.linspace(560, 480, 30)
    result = analyse(np.concatenate([strain, necking_strain]), np.concatenate([stress, necking_stress]))
    assert result == analyse(strain, stress)


def test_tolerates_measurement_noise():
    strain, stress = ramberg_osgood(113_800, 880, 950)
    noisy = stress + np.random.default_rng(7).normal(0, 2, len(stress))
    result = analyse(strain, noisy)
    assert result["youngs_modulus_gpa"] == pytest.approx(113.8, rel=0.02)
    assert result["yield_strength_mpa"] == pytest.approx(880, rel=0.02)


@pytest.mark.parametrize(
    "strain, stress, message",
    [
        ([0.001, 0.002], [10, 20], "at least 20 points"),
        (np.linspace(0, 0.01, 30), np.linspace(0, 300, 29), "same length"),
        (np.zeros(30), np.linspace(0, 300, 30), "must increase"),
        (np.linspace(0, 0.004, 50), np.linspace(0, 400, 50), "no offset yield point"),
        (np.linspace(0, 0.01, 30), np.full(30, np.nan), "not finite"),
    ],
)
def test_rejects_curves_it_cannot_analyse(strain, stress, message):
    with pytest.raises(ValueError, match=message):
        analyse(strain, stress)
