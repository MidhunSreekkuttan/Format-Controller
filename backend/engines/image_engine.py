from __future__ import annotations

from io import BytesIO
from typing import Any

from fastapi import HTTPException
from PIL import Image, ImageOps, UnidentifiedImageError

from config import MAX_IMAGE_PIXELS
from validators import IMAGE_OUTPUTS, canonical_ext

Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS

COMPRESSION_PRESETS: dict[str, dict[str, Any]] = {
    "low": {"quality": 90, "png_colors": None, "max_dimension": None, "strip_metadata": False},
    "balanced": {"quality": 78, "png_colors": None, "max_dimension": None, "strip_metadata": True},
    "high": {"quality": 58, "png_colors": 128, "max_dimension": 2048, "strip_metadata": True},
}


def _resize_image(
    image: Image.Image,
    target_width: int | None,
    target_height: int | None,
    maintain_aspect: bool,
    resize_mode: str,
) -> Image.Image:
    orig_w, orig_h = image.size
    if not target_width and not target_height:
        return image

    if target_width is not None and (target_width < 1 or target_width > 8192):
        raise HTTPException(status_code=400, detail="Width must be between 1 and 8192 pixels.")
    if target_height is not None and (target_height < 1 or target_height > 8192):
        raise HTTPException(status_code=400, detail="Height must be between 1 and 8192 pixels.")

    if maintain_aspect:
        if target_width and not target_height:
            new_w = target_width
            new_h = max(1, round(orig_h * (target_width / orig_w)))
            size = (new_w, new_h)
        elif target_height and not target_width:
            new_h = target_height
            new_w = max(1, round(orig_w * (target_height / orig_h)))
            size = (new_w, new_h)
        elif resize_mode == "fill":
            return ImageOps.fit(image, (target_width or orig_w, target_height or orig_h), method=Image.Resampling.LANCZOS)
        else:
            copy = image.copy()
            copy.thumbnail((target_width or orig_w, target_height or orig_h), Image.Resampling.LANCZOS)
            return copy
    else:
        size = (target_width or orig_w, target_height or orig_h)

    if size[0] * size[1] > MAX_IMAGE_PIXELS:
        raise HTTPException(status_code=413, detail="Requested output image dimensions exceed pixel limits.")
    return image.resize(size, Image.Resampling.LANCZOS)


def _prepare_mode_and_save(
    image: Image.Image,
    output_format: str,
    quality: int,
    strip_metadata: bool,
    png_colors: int | None = None,
) -> bytes:
    working = image
    if output_format == "JPEG":
        if working.mode in ("RGBA", "LA") or "transparency" in working.info:
            rgba = working.convert("RGBA")
            background = Image.new("RGB", rgba.size, "white")
            background.paste(rgba, mask=rgba.getchannel("A"))
            working = background
        elif working.mode != "RGB":
            working = working.convert("RGB")
    elif output_format == "WEBP":
        if working.mode not in ("RGB", "RGBA"):
            working = working.convert("RGBA" if "A" in working.getbands() else "RGB")
    elif output_format == "PNG" and png_colors:
        if working.mode not in ("RGB", "RGBA"):
            working = working.convert("RGBA" if "A" in working.getbands() else "RGB")
        working = working.quantize(colors=png_colors, method=Image.Quantize.FASTOCTREE if working.mode == "RGBA" else Image.Quantize.MEDIANCUT)

    save_kwargs: dict[str, Any] = {}
    if output_format == "JPEG":
        save_kwargs = {"quality": quality, "optimize": True, "progressive": True}
    elif output_format == "WEBP":
        save_kwargs = {"quality": quality, "method": 4}
    elif output_format == "PNG":
        compress_level = 9 if quality <= 80 else 6
        save_kwargs = {"optimize": True, "compress_level": compress_level}

    if not strip_metadata and "exif" in image.info and output_format in ("JPEG", "WEBP"):
        save_kwargs["exif"] = image.info["exif"]

    result = BytesIO()
    working.save(result, format=output_format, **save_kwargs)
    return result.getvalue()


def convert_image(raw: bytes, target: str, settings: dict[str, Any] | None = None) -> tuple[bytes, dict[str, Any]]:
    opts = settings or {}
    quality = int(opts.get("quality", 88))
    if quality < 10 or quality > 100:
        raise HTTPException(status_code=400, detail="Image quality must be between 10 and 100.")

    width = int(opts["width"]) if opts.get("width") not in (None, "") else None
    height = int(opts["height"]) if opts.get("height") not in (None, "") else None
    maintain_aspect = bool(opts.get("maintainAspect", True))
    resize_mode = str(opts.get("resizeMode", "fit"))
    strip_metadata = bool(opts.get("stripMetadata", False))

    output_format = IMAGE_OUTPUTS.get(target)
    if not output_format:
        raise HTTPException(status_code=400, detail="Unsupported target image format.")

    try:
        with Image.open(BytesIO(raw)) as source:
            source.load()
            image = ImageOps.exif_transpose(source)
            resized = _resize_image(image, width, height, maintain_aspect, resize_mode)
            output_bytes = _prepare_mode_and_save(resized, output_format, quality, strip_metadata)
            return output_bytes, {
                "width": resized.width,
                "height": resized.height,
                "quality": quality if output_format in ("JPEG", "WEBP") else None,
            }
    except HTTPException:
        raise
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError):
        raise HTTPException(status_code=415, detail="That file could not be read as a supported image.") from None


def compress_image(
    raw: bytes,
    source_ext: str,
    preset: str = "balanced",
    settings: dict[str, Any] | None = None,
) -> tuple[bytes, str, dict[str, Any]]:
    opts = settings or {}
    preset_key = preset.lower().strip()
    if preset_key not in ("low", "balanced", "high", "custom"):
        raise HTTPException(status_code=400, detail="Invalid compression preset.")

    base = COMPRESSION_PRESETS.get(preset_key, COMPRESSION_PRESETS["balanced"]).copy()
    quality = int(opts.get("quality", base["quality"])) if preset_key == "custom" else base["quality"]
    if quality < 10 or quality > 100:
        raise HTTPException(status_code=400, detail="Quality must be between 10 and 100.")

    strip_metadata = bool(opts.get("stripMetadata", base["strip_metadata"]))
    max_dim = opts.get("maxDimension", base["max_dimension"])
    max_dim_int = int(max_dim) if max_dim not in (None, "") else None
    png_colors = base["png_colors"]
    if preset_key == "custom" and quality < 70:
        png_colors = 128

    canon = canonical_ext(source_ext)
    requested_target = str(opts.get("targetFormat", "auto")).lower().strip()
    if requested_target and requested_target != "auto":
        if requested_target not in IMAGE_OUTPUTS:
            raise HTTPException(status_code=400, detail="Unsupported target format for image compression.")
        target_ext = canonical_ext(requested_target)
    else:
        target_ext = canon if canon in ("png", "jpg", "webp") else "webp"

    output_format = IMAGE_OUTPUTS[target_ext]

    try:
        with Image.open(BytesIO(raw)) as source:
            source.load()
            image = ImageOps.exif_transpose(source)
            orig_w, orig_h = image.size
            working = image
            if max_dim_int and max(orig_w, orig_h) > max_dim_int:
                working = image.copy()
                working.thumbnail((max_dim_int, max_dim_int), Image.Resampling.LANCZOS)

            compressed = _prepare_mode_and_save(
                working,
                output_format,
                quality=quality,
                strip_metadata=strip_metadata,
                png_colors=png_colors if output_format == "PNG" else None,
            )

            note = ""
            if len(compressed) >= len(raw) and target_ext == canon and not max_dim_int:
                note = "This image is already well compressed; size reduction was minimal at this preset."

            return compressed, target_ext, {
                "width": working.width,
                "height": working.height,
                "originalWidth": orig_w,
                "originalHeight": orig_h,
                "quality": quality,
                "lossy": output_format in ("JPEG", "WEBP") or bool(png_colors),
                "note": note,
            }
    except HTTPException:
        raise
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError):
        raise HTTPException(status_code=415, detail="That image could not be compressed.") from None
