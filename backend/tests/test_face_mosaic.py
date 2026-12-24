import json

import pytest
from PIL import Image

from app.services.derive import _decoded_rgb
from app.worker import face_mosaic


def test_only_the_face_area_is_covered():
    image = Image.effect_noise((200, 100), 90).convert("RGB")
    result = face_mosaic.mosaic(image, [(100, 40, 140, 80), (190, 90, 260, 160)])
    assert result.crop((0, 0, 85, 100)).tobytes() == image.crop((0, 0, 85, 100)).tobytes()
    colors = result.crop((90, 30, 151, 91)).getcolors()
    assert len(colors) <= face_mosaic.BLOCKS ** 2
    assert result.getpixel((199, 99)) != image.getpixel((199, 99))


def test_worker_writes_every_image_it_could_check(tmp_path, monkeypatch, capsys):
    for name in ("face", "empty"):
        Image.effect_noise((64, 48), 90).convert("RGB").save(tmp_path / f"{name}.png")
    (tmp_path / "broken.png").write_text("not an image")
    size = iter([[(10, 10, 30, 30)], []])
    monkeypatch.setattr(face_mosaic, "load_detector", lambda: lambda image: next(size))
    jobs = tmp_path / "jobs.json"
    names = ("face", "empty", "broken")
    jobs.write_text(json.dumps([[str(tmp_path / f"{n}.png"), str(tmp_path / f"{n}-out.png")] for n in names]))
    face_mosaic.main(jobs)
    rows = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert [row["faces"] for row in rows] == [1, 0, 0] and "error" in rows[2]
    assert [(tmp_path / f"{n}-out.png").exists() for n in names] == [True, True, False]


@pytest.mark.parametrize("extension", ["avif", "bmp", "dng", "heic", "heif", "jp2", "jpeg", "jpeg2000", "jpg",
                                       "mpo", "png", "tif", "tiff", "webp"])
@pytest.mark.parametrize("boxes", [[], [(10, 10, 30, 30)]])
def test_only_one_checked_image_is_stored_in_every_format(tmp_path, monkeypatch, extension, boxes):
    first, second = (Image.effect_noise((64, 48), 90).convert("RGB") for _ in range(2))
    source, target = tmp_path / f"source.{extension}", tmp_path / f"target.{extension}"
    exif = Image.Exif()
    exif[270] = "hidden"
    if extension in {"tif", "tiff", "webp", "mpo"}:
        first.save(source, save_all=True, append_images=[second], exif=exif)
    elif extension in {"jpg", "jpeg", "png", "avif", "heic", "heif"}:
        first.save(source, exif=exif)
    else:
        first.save(source, format={"dng": "PNG", "jpeg2000": "JPEG2000"}.get(extension))
    monkeypatch.setattr(face_mosaic, "load_detector", lambda: lambda image: boxes)
    jobs = tmp_path / "jobs.json"
    jobs.write_text(json.dumps([[str(source), str(target)]]))
    face_mosaic.main(jobs)
    with Image.open(target) as stored:
        assert getattr(stored, "n_frames", 1) == 1
        assert 270 not in stored.getexif() or extension in {"tif", "tiff"} and stored.getexif()[270] != "hidden"
    with _decoded_rgb(target, extension) as decoded:
        assert decoded.size == (64, 48)
