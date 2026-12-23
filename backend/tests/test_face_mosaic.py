import json

from PIL import Image

from app.worker import face_mosaic


def test_only_the_face_area_is_covered():
    image = Image.effect_noise((200, 100), 90).convert("RGB")
    result = face_mosaic.mosaic(image, [(100, 40, 140, 80), (190, 90, 260, 160)])
    assert result.crop((0, 0, 85, 100)).tobytes() == image.crop((0, 0, 85, 100)).tobytes()
    colors = result.crop((90, 30, 151, 91)).getcolors()
    assert len(colors) <= face_mosaic.BLOCKS ** 2
    assert result.getpixel((199, 99)) != image.getpixel((199, 99))


def test_worker_writes_only_images_with_faces(tmp_path, monkeypatch, capsys):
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
    assert [(tmp_path / f"{n}-out.png").exists() for n in names] == [True, False, False]
