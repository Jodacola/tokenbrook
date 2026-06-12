#!/usr/bin/env python3
"""Render randomly-colored character variations from layered sprite sheets.

Reads char-builder-data.json, and for each hair style generates N variations.
Each variation is a single "theme" (skin / shoes / pants / shirt / hair colors
plus a hair style) applied identically to both the walking and sitting poses, so
the same character appears consistently in both. Layers are grayscale sheets that
get recolored via a multiply blend (out = gray * color / 255) with alpha kept.

Walking poses have multiple frames per direction -> animated GIF.
Sitting poses have one frame per direction -> still PNG.
"""

import argparse
import json
import math
import os
import random
import re
from collections import namedtuple

from PIL import Image, ImageChops, ImageDraw, ImageFont

Theme = namedtuple("Theme", ["skin", "shoes", "pants", "shirt", "hair", "hair_style"])

# Which palette each layer draws its color from. body and head intentionally
# share "bodyAndHead" so a character's skin tone is coherent.
LAYER_PALETTE = {
    "body": "bodyAndHead",
    "shoes": "shoes",
    "pants": "pants",
    "shirt": "shirt",
    "head": "bodyAndHead",
    "hair": "hair",
}


def load_config(path):
    with open(path) as f:
        return json.load(f)


def flatten_positioning(block):
    """Return a flat list of {direction, positions} dicts.

    Handles both the double-nested walking shape ([[ {..}, .. ]]) and the flat
    sitting shape ([ {..}, .. ]) by unwrapping list layers until we hit dicts.
    """
    items = block
    while items and isinstance(items[0], list):
        flat = []
        for sub in items:
            flat.extend(sub)
        items = flat
    return items


def hex_to_rgb(value):
    value = value.lstrip("#")
    return tuple(int(value[i:i + 2], 16) for i in (0, 2, 4))


class SheetCache:
    """Opens each source sheet once, as RGBA."""

    def __init__(self, assets_dir):
        self.assets_dir = assets_dir
        self._cache = {}

    def get(self, filename):
        if filename not in self._cache:
            full = os.path.join(self.assets_dir, filename)
            self._cache[filename] = Image.open(full).convert("RGBA")
        return self._cache[filename]


def multiply(crop, rgb):
    """Multiply-blend an RGBA crop by a solid color, preserving alpha."""
    r, g, b, a = crop.split()
    tint = Image.new("RGB", crop.size, rgb)
    blended = ImageChops.multiply(Image.merge("RGB", (r, g, b)), tint)
    blended.putalpha(a)
    return blended


def compose_frame(sources, x, y, theme, fw, fh, cache):
    """Build one composited 32x50 RGBA frame at sheet position (x, y)."""
    frame = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
    for layer, palette_key in LAYER_PALETTE.items():
        if layer == "hair":
            src_name = sources["hair"][theme.hair_style]
            color = theme.hair
        else:
            src_name = sources[layer]
            color = getattr(theme, "skin" if palette_key == "bodyAndHead" else layer)
        crop = cache.get(src_name).crop((x, y, x + fw, y + fh))
        frame = Image.alpha_composite(frame, multiply(crop, color))
    return frame


def rgba_to_p(frame):
    """Convert an RGBA frame to a paletted image with a transparent index.

    Sources have hard-edged alpha, so binary thresholding is lossless here.
    """
    p = frame.convert("RGB").convert("P", palette=Image.ADAPTIVE, colors=255)
    alpha = frame.getchannel("A")
    mask = alpha.point(lambda v: 255 if v <= 128 else 0)
    p.paste(255, mask)  # index 255 reserved for transparency
    p.info["transparency"] = 255
    return p


def save_output(frames, path_base, duration, scale):
    if scale > 1:
        w, h = frames[0].size
        frames = [f.resize((w * scale, h * scale), Image.NEAREST) for f in frames]

    if len(frames) > 1:
        paletted = [rgba_to_p(f) for f in frames]
        paletted[0].save(
            path_base + ".gif",
            save_all=True,
            append_images=paletted[1:],
            duration=duration,
            loop=0,
            disposal=2,
            transparency=255,
        )
        return path_base + ".gif"

    frames[0].save(path_base + ".png")
    return path_base + ".png"


def random_theme(palette, hair_style):
    return Theme(
        skin=hex_to_rgb(random.choice(palette["bodyAndHead"])),
        shoes=hex_to_rgb(random.choice(palette["shoes"])),
        pants=hex_to_rgb(random.choice(palette["pants"])),
        shirt=hex_to_rgb(random.choice(palette["shirt"])),
        hair=hex_to_rgb(random.choice(palette["hair"])),
        hair_style=hair_style,
    )


def collect_pose(block, theme, fw, fh, cache):
    """Return an ordered list of (direction, [frames]) for one pose."""
    sources = block["sources"]
    result = []
    for entry in flatten_positioning(block["positioning"]):
        frames = [
            compose_frame(sources, x, y, theme, fw, fh, cache)
            for x, y in entry["positions"]
        ]
        result.append((entry["direction"], frames))
    return result


def build_card(poses, fw, fh, scale, gap):
    """Compose a contact card: one row per pose, one column per direction.

    Walking row animates (its frames cycle); single-frame poses stay static. The
    `gap` between cells is in final pixels and is NOT affected by `scale`.
    """
    cell_w, cell_h = fw * scale, fh * scale
    rows = list(poses.items())  # [(pose_key, [(direction, frames), ...]), ...]
    directions = [d for d, _ in rows[0][1]]
    ncols, nrows = len(directions), len(rows)
    card_w = ncols * cell_w + (ncols - 1) * gap
    card_h = nrows * cell_h + (nrows - 1) * gap

    nframes = max(len(frames) for _, pose in rows for _, frames in pose)
    card_frames = []
    for k in range(nframes):
        canvas = Image.new("RGBA", (card_w, card_h), (0, 0, 0, 0))
        for r, (_, pose) in enumerate(rows):
            by_dir = dict(pose)
            for c, direction in enumerate(directions):
                frames = by_dir.get(direction)
                if not frames:
                    continue
                cell = frames[k % len(frames)]
                if scale > 1:
                    cell = cell.resize((cell_w, cell_h), Image.NEAREST)
                canvas.alpha_composite(cell, (c * (cell_w + gap), r * (cell_h + gap)))
        card_frames.append(canvas)
    return card_frames


def _label_font(scale):
    size = max(16, 8 * scale)
    try:
        return ImageFont.load_default(size=size), size
    except TypeError:  # very old Pillow without sizeable default font
        return ImageFont.load_default(), 11


def _squarest_cols(n, block_w, block_h, gap):
    """Column count whose grid gives the most square overall pixel dimensions."""
    best_cols, best_ratio = 1, None
    for cols in range(1, n + 1):
        rows = -(-n // cols)  # ceil
        w = cols * block_w + (cols - 1) * gap
        h = rows * block_h + (rows - 1) * gap
        ratio = max(w, h) / min(w, h)
        if best_ratio is None or ratio < best_ratio:
            best_cols, best_ratio = cols, ratio
    return best_cols


def build_supercard(cards, scale, gap):
    """Lay every generation's card out in a near-square grid, each under a
    "Generation N" label.

    `cards` is [(gen, [card_frames]), ...]. All cards share a size. Cells already
    carry `scale`; only `gap` (fixed px) separates the blocks in both axes.
    """
    card_w, card_h = cards[0][1][0].size
    font, font_size = _label_font(scale)
    label_h = font_size + 6
    block_w, block_h = card_w, label_h + card_h

    n = len(cards)
    cols = _squarest_cols(n, block_w, block_h, gap)
    rows = -(-n // cols)
    total_w = cols * block_w + (cols - 1) * gap
    total_h = rows * block_h + (rows - 1) * gap

    nframes = max(len(frames) for _, frames in cards)
    out = []
    for k in range(nframes):
        canvas = Image.new("RGBA", (total_w, total_h), (0, 0, 0, 0))
        draw = ImageDraw.Draw(canvas)
        for i, (gen, frames) in enumerate(cards):
            x = (i % cols) * (block_w + gap)
            y = (i // cols) * (block_h + gap)
            draw.text((x + 2, y), f"Generation {gen}", fill=(34, 34, 34, 255), font=font)
            canvas.alpha_composite(frames[k % len(frames)], (x, y + label_h))
        out.append(canvas)
    return out


# ---------------------------------------------------------------------------
# PixiJS atlas export
#
# Packs a deterministic set of character variations into a single spritesheet
# (PNG + Pixi-format JSON) plus an extensible manifest. The office-visualization
# frontend consumes these instead of the GIF/PNG art (WebGL wants a texture
# atlas, not GIFs). Frame/animation names follow "c{index}_{pose}_{direction}".
# ---------------------------------------------------------------------------

def atlas_themes(palette, hair_styles, count):
    """Deterministic list of `count` themes (caller seeds RNG beforehand).

    Hair styles are cycled across the set so a capped count still varies.
    """
    return [random_theme(palette, i % hair_styles) for i in range(count)]


def build_atlas(config, cache, themes, fw, fh, poses=("walking", "sitting")):
    """Compose every character's frames and pack them into one atlas image.

    Returns (atlas_image, frames_dict, animations_dict, directions, pose_frames)
    where frames_dict/animations_dict are in PixiJS spritesheet format.
    """
    entries = []          # [(name, image), ...] in packing order
    animations = {}        # anim name -> [frame names]
    directions = None
    pose_frames = {}       # pose -> frame count per direction

    for idx, theme in enumerate(themes):
        for pose_key in poses:
            pose = collect_pose(config[pose_key], theme, fw, fh, cache)
            if directions is None:
                directions = [d for d, _ in pose]
            pose_frames.setdefault(pose_key, len(pose[0][1]))
            for direction, frames in pose:
                names = []
                for fi, frame in enumerate(frames):
                    name = f"c{idx}_{pose_key}_{direction}_{fi:02d}"
                    entries.append((name, frame))
                    names.append(name)
                animations[f"c{idx}_{pose_key}_{direction}"] = names

    total = len(entries)
    cols = max(1, math.ceil(math.sqrt(total)))
    rows = math.ceil(total / cols)
    atlas = Image.new("RGBA", (cols * fw, rows * fh), (0, 0, 0, 0))
    frames_dict = {}
    for i, (name, img) in enumerate(entries):
        x, y = (i % cols) * fw, (i // cols) * fh
        atlas.alpha_composite(img, (x, y))
        frames_dict[name] = {
            "frame": {"x": x, "y": y, "w": fw, "h": fh},
            "rotated": False,
            "trimmed": False,
            "spriteSourceSize": {"x": 0, "y": 0, "w": fw, "h": fh},
            "sourceSize": {"w": fw, "h": fh},
        }
    return atlas, frames_dict, animations, directions, pose_frames


# ---------------------------------------------------------------------------
# Office furniture atlas
#
# Slices the office prop sheets (carpet tiles, desk, laptop, chair) into
# individual frames and shelf-packs them into a second spritesheet
# (office.png + office.json) the frontend loads alongside the character atlas.
# ---------------------------------------------------------------------------

# Each pack: source PNG, optional JSONC slice manifest, output frame prefix,
# and a post-crop scale factor. Manifest-less packs export the whole image as
# one frame named `name`; manifest layers become `{name}_{direction}` (or
# `{name}_{index:02d}` when anonymous). New furniture is added by appending
# an entry here.
OFFICE_PACKS = [
    {"png": "carpet.png", "manifest": "carpet.manifest.jsonc",
     "name": "carpet", "scale": 0.5},  # 64x64 tiles -> 32x32
    {"png": "desk.png", "manifest": None, "name": "desk", "scale": 1},
    {"png": "laptop.png", "manifest": "laptop.manifest.jsonc",
     "name": "laptop", "scale": 1},
    {"png": "office-chair.png", "manifest": "office-chair.manifest.jsonc",
     "name": "chair", "scale": 1},
    {"png": "internal-walls.png", "manifest": "internal-walls.manifest.jsonc",
     "name": "iwall", "scale": 0.5},   # 32x96 wall parts -> 16x48
    {"png": "counters-cabinets.png", "manifest": "counters-cabinets.manifest.jsonc",
     "name": "counter", "scale": 1},
    # trim: items float centered in their cells; crop to the art's alpha bbox
    # so the frontend can anchor their true bottom edge onto the countertop
    {"png": "clutter.png", "manifest": "clutter.manifest.jsonc",
     "name": "clutter", "scale": 1, "trim": True},
    {"png": "external-walls.png", "manifest": "external-walls.manifest.jsonc",
     "name": "ewall", "scale": 0.5},   # 32x96 wall parts -> 16x48
    {"png": "wall-borders.png", "manifest": "wall-borders.manifest.jsonc",
     "name": "border", "scale": 1},
    {"png": "entrance-steps.png", "manifest": None, "name": "steps", "scale": 1},
    {"png": "inner-stairs.png", "manifest": None, "name": "stairs", "scale": 1},
    {"png": "terrain.png", "manifest": "terrain.manifest.jsonc",
     "name": "terrain", "scale": 1},
]

# Wall-style layers carry three `positions` (left cap, tile-able middle, right
# cap) instead of a single `position`; their parts export with these suffixes.
WALL_PARTS = ("left", "mid", "right")


def load_jsonc(path):
    """Load a JSONC file by stripping // line comments (none occur in strings)."""
    with open(path) as f:
        return json.loads(re.sub(r"//.*", "", f.read()))


def office_slices(cache):
    """Slice every OFFICE_PACKS sheet into named frames.

    Returns an ordered list of (name, image), scaled with NEAREST to keep
    pixel art crisp.
    """
    entries = []
    for pack in OFFICE_PACKS:
        sheet = cache.get(pack["png"])
        if not pack["manifest"]:
            entries.append((pack["name"], sheet))
            continue
        layers = load_jsonc(os.path.join(cache.assets_dir, pack["manifest"]))["layers"]
        for i, layer in enumerate(layers):
            key = (layer.get("direction") or layer.get("object")
                   or layer.get("color") or f"{i:02d}")
            if "positions" in layer:
                spots = [(f"{key}_{part}", pos)
                         for part, pos in zip(WALL_PARTS, layer["positions"])]
            else:
                spots = [(key, layer["position"])]
            w, h = layer["size"]
            for suffix, (x, y) in spots:
                crop = sheet.crop((x, y, x + w, y + h))
                if pack.get("trim"):
                    crop = crop.crop(crop.getbbox())
                    w, h = crop.size
                if pack["scale"] != 1:
                    crop = crop.resize((round(w * pack["scale"]),
                                        round(h * pack["scale"])), Image.NEAREST)
                entries.append((f"{pack['name']}_{suffix}", crop))
    return entries


def pack_shelves(entries, max_width=1024):
    """Shelf-pack variable-size frames: tallest first, rows fill left-to-right.

    Returns (atlas_image, frames_dict) with frames in PixiJS spritesheet format.
    """
    placed, x, y, row_h = [], 0, 0, 0
    for name, img in sorted(entries, key=lambda e: -e[1].height):
        if x and x + img.width > max_width:
            x, y, row_h = 0, y + row_h, 0
        placed.append((name, img, x, y))
        x += img.width
        row_h = max(row_h, img.height)

    atlas = Image.new("RGBA", (max(px + img.width for _, img, px, _ in placed),
                               y + row_h), (0, 0, 0, 0))
    frames_dict = {}
    for name, img, px, py in placed:
        atlas.alpha_composite(img, (px, py))
        w, h = img.size
        frames_dict[name] = {
            "frame": {"x": px, "y": py, "w": w, "h": h},
            "rotated": False,
            "trimmed": False,
            "spriteSourceSize": {"x": 0, "y": 0, "w": w, "h": h},
            "sourceSize": {"w": w, "h": h},
        }
    return atlas, frames_dict


def export_office_atlas(cache, out_dir):
    """Write office.png + office.json; return the manifest "office" block."""
    os.makedirs(out_dir, exist_ok=True)
    entries = office_slices(cache)
    atlas, frames_dict = pack_shelves(entries)
    image_name, sheet_name = "office.png", "office.json"
    atlas.save(os.path.join(out_dir, image_name))

    sheet = {
        "frames": frames_dict,
        "animations": {},
        "meta": {
            "app": "tokenbrook",
            "image": image_name,
            "format": "RGBA8888",
            "size": {"w": atlas.width, "h": atlas.height},
            "scale": "1",
        },
    }
    with open(os.path.join(out_dir, sheet_name), "w") as f:
        json.dump(sheet, f)

    def size(name):  # packed size of a frame, for the frontend contract below
        s = frames_dict[name]["sourceSize"]
        return {"w": s["w"], "h": s["h"]}

    # pack_shelves reorders frames by height; recover authoring order for the
    # variant lists below.
    ordered = [n for n, _ in entries]
    iwalls = [n for n in ordered if n.startswith("iwall_") and n.endswith("_mid")]
    ewall_colors = [n[len("ewall_"):-len("_mid")] for n in ordered
                    if n.startswith("ewall_") and n.endswith("_mid")]
    clutter = [n for n in ordered if n.startswith("clutter_")]
    terrain = [n[len("terrain_"):] for n in ordered if n.startswith("terrain_")]

    # This structure is a contract with the frontend -- keys and frame names
    # must not change without a matching web/main.js update.
    block = {
        "atlas": sheet_name,
        "image": image_name,
        "carpets": {
            "prefix": "carpet_",
            "count": sum(1 for n in frames_dict if n.startswith("carpet_")),
        },
        "desk": {"frame": "desk", **size("desk")},
        "laptop": {"off": "laptop_down-off", "on": "laptop_down-on",
                   **size("laptop_down-off")},
        "chair": {"up": "chair_up", "rightChair": "chair_right-chair",
                  "rightHandle": "chair_right-handle", "down": "chair_down",
                  **size("chair_up")},
        # walls: frames are "{prefix}{variant}_{left|mid|right}"; internal
        # variants are zero-padded indices, external variants are color names.
        "walls": {"prefix": "iwall_", "count": len(iwalls),
                  **size("iwall_00_mid")},
        "extWalls": {"prefix": "ewall_", "colors": ewall_colors,
                     **size(f"ewall_{ewall_colors[0]}_mid")},
        "counter": {"left": "counter_counter-left",
                    "tile": "counter_counter-tile",
                    "right": "counter_counter-right",
                    "drawers": "counter_drawers",
                    "cabinetLeft": "counter_cabinet-left",
                    "cabinetRight": "counter_cabinet-right",
                    **size("counter_counter-tile")},
        "clutter": {"frames": clutter},  # trimmed, so sizes vary per frame
        # trim capping the walls: frames are "{prefix}{direction}" using the
        # wall-borders manifest's direction names; w/h is the corner size
        # (= trim thickness)
        "borders": {"prefix": "border_", **size("border_top-left-corner")},
        "steps": {"frame": "steps", **size("steps")},
        "stairs": {"frame": "stairs", **size("stairs")},
        # outdoor terrain: variant lists for the random picks, plus the
        # "dirt-to-grass-{side}" edge tiles (mostly grass; the dirt fringe is
        # on the named side) addressed as "{prefix}{edgePrefix}{side}".
        "terrain": {
            "prefix": "terrain_",
            "tile": 32,
            "smallBushes": [n for n in terrain if n.startswith("small-bush")],
            "bigBushes": [n for n in terrain if n.startswith("big-bush")],
            "grass": [n for n in terrain if n.startswith("grass-texture")],
            "dirt": [n for n in terrain if n.startswith("dirt-texture")],
            "edgePrefix": "dirt-to-grass-",
            # convex dirt corners ("grass-to-dirt-{top,bottom}-{left,right}":
            # mostly grass, a dirt arc in the quadrant facing the named
            # corner) for capping the ends of dirt paths.
            "dirtCapPrefix": "grass-to-dirt-",
            # west-bank brook scenery: "grass-to-water-{side}" edge tiles
            # (water with a grass fringe on the named side) around
            # "water-center", the animated waterfall frames, and the trees.
            "waterEdgePrefix": "grass-to-water-",
            "waterCenter": "water-center",
            # concave shore elbows ("water-to-grass-{corner}": mostly water,
            # a grass arc poking in from the corner OPPOSITE the named one)
            # for bends and pool joins.
            "waterElbowPrefix": "water-to-grass-",
            "waterfall": [n for n in terrain if n.startswith("waterfall-")],
            "trees": [n for n in terrain if n.startswith("tree-")],
        },
    }
    print(f"Wrote office atlas ({len(frames_dict)} frames, "
          f"{atlas.width}x{atlas.height}) to {out_dir}/")
    return block


def write_atlas(out_dir, atlas, frames_dict, animations, directions,
                pose_frames, count, duration, fw, fh, office=None):
    """Write characters.png, characters.json (Pixi sheet) and manifest.json."""
    os.makedirs(out_dir, exist_ok=True)
    image_name, sheet_name = "characters.png", "characters.json"
    atlas.save(os.path.join(out_dir, image_name))

    sheet = {
        "frames": frames_dict,
        "animations": animations,
        "meta": {
            "app": "tokenbrook",
            "image": image_name,
            "format": "RGBA8888",
            "size": {"w": atlas.width, "h": atlas.height},
            "scale": "1",
        },
    }
    with open(os.path.join(out_dir, sheet_name), "w") as f:
        json.dump(sheet, f)

    fps = round(1000 / duration) if duration else 0
    poses_meta = {}
    for pose, n in pose_frames.items():
        meta = {"animated": n > 1, "frameCount": n}
        if n > 1:
            meta["fps"] = fps
        poses_meta[pose] = meta

    manifest = {
        "version": 1,
        "frame": {"w": fw, "h": fh},
        "characters": {
            "atlas": sheet_name,
            "image": image_name,
            "count": count,            # agent type -> character is `look % count`
            "modulo": count,
            "directions": directions,
            "poses": poses_meta,
            "namePattern": "c{index}_{pose}_{direction}",
        },
        # Sprite packs (rooms, desks, props) plug in here. The frontend treats
        # a null/absent pack as "use the built-in default".
        "office": office,
    }
    with open(os.path.join(out_dir, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=2)


def export_atlas(config, palette, cache, fw, fh, count, seed, duration, out_dir):
    """Generate the deterministic atlases + manifest at `out_dir`."""
    random.seed(seed if seed is not None else 0)  # atlas is always reproducible
    hair_styles = len(config["walking"]["sources"]["hair"])
    themes = atlas_themes(palette, hair_styles, count)
    atlas, frames_dict, animations, directions, pose_frames = build_atlas(
        config, cache, themes, fw, fh)
    office = export_office_atlas(cache, out_dir)
    write_atlas(out_dir, atlas, frames_dict, animations, directions,
                pose_frames, count, duration, fw, fh, office)
    print(f"Wrote atlas ({count} characters, {atlas.width}x{atlas.height}) "
          f"to {out_dir}/")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", default="char-builder-data.json")
    parser.add_argument("--assets", default="assets")
    parser.add_argument("--out", default="output")
    parser.add_argument("--generations", type=int, default=5,
                        help="variations per hair style")
    parser.add_argument("--duration", type=int, default=120,
                        help="ms per frame for animated GIFs")
    parser.add_argument("--seed", type=int, default=None,
                        help="seed for reproducible color choices")
    parser.add_argument("--scale", type=int, default=1,
                        help="nearest-neighbor upscale factor")
    parser.add_argument("--gap", type=int, default=20,
                        help="px gap between cells on the card (not scaled)")
    parser.add_argument("--atlas", action="store_true",
                        help="also emit a PixiJS spritesheet atlas + manifest")
    parser.add_argument("--atlas-only", action="store_true",
                        help="emit only the atlas + manifest (skip gif/png/cards)")
    parser.add_argument("--atlas-count", type=int, default=10,
                        help="number of character variations in the atlas")
    parser.add_argument("--atlas-out", default="web/assets",
                        help="output dir for the atlas + manifest")
    args = parser.parse_args()

    config = load_config(args.data)
    palette = config["palette"]
    fw, fh = config["frame"]["x"], config["frame"]["y"]
    cache = SheetCache(args.assets)

    if args.atlas or args.atlas_only:
        export_atlas(config, palette, cache, fw, fh, args.atlas_count,
                     args.seed, args.duration, args.atlas_out)
    if args.atlas_only:
        return

    if args.seed is not None:
        random.seed(args.seed)
    os.makedirs(args.out, exist_ok=True)

    hair_styles = len(config["walking"]["sources"]["hair"])
    cards = []
    gen = 0
    for hair_style in range(hair_styles):
        for _ in range(args.generations):
            theme = random_theme(palette, hair_style)
            gen_dir = os.path.join(args.out, str(gen))
            os.makedirs(gen_dir, exist_ok=True)

            poses = {}
            for pose_key in ("walking", "sitting"):
                poses[pose_key] = collect_pose(config[pose_key], theme, fw, fh, cache)
                for direction, frames in poses[pose_key]:
                    base = os.path.join(gen_dir, f"{pose_key}_{direction}_{gen}")
                    save_output(frames, base, args.duration, args.scale)

            card = build_card(poses, fw, fh, args.scale, args.gap)
            save_output(card, os.path.join(gen_dir, f"card_{gen}"),
                        args.duration, 1)  # cells pre-scaled; gap must stay fixed
            cards.append((gen, card))
            gen += 1

    if cards:
        supercard = build_supercard(cards, args.scale, args.gap)
        save_output(supercard, os.path.join(args.out, "supercard"), args.duration, 1)

    total = gen
    print(f"Generated {total} characters "
          f"({hair_styles} hair styles x {args.generations}) into {args.out}/")


if __name__ == "__main__":
    main()
