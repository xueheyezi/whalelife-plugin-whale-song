# Copyright (c) 2026 Whale Song contributors.
# SPDX-License-Identifier: AGPL-3.0-only
# Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
#
# Read-only validation for user-supplied RVC checkpoints. PyTorch is always
# called with weights_only=True; this script never loads or executes a model.

from __future__ import annotations

import collections.abc
import json
import os
import sys
import zipfile


MARKER = "WHALE_SONG_RVC_VALIDATION:"
ERROR_MARKER = "WHALE_SONG_RVC_VALIDATION_ERROR:"
MAX_MODEL_BYTES = 512 * 1024 * 1024
MAX_INDEX_BYTES = 512 * 1024 * 1024
MAX_MODEL_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024
MAX_MODEL_ARCHIVE_ENTRIES = 10000
VALID_SAMPLE_RATES = {32000, 40000, 48000}
VALID_VERSIONS = {"v1", "v2"}


class ValidationError(Exception):
    pass


def require_regular_file(path: str, label: str, maximum: int) -> int:
    try:
        info = os.stat(path)
    except OSError as exc:
        raise ValidationError(f"{label}不存在或无法读取。") from exc
    if not os.path.isfile(path) or os.path.islink(path):
        raise ValidationError(f"{label}不是普通文件。")
    if info.st_size <= 0:
        raise ValidationError(f"{label}为空。")
    if info.st_size > maximum:
        raise ValidationError(f"{label}超过校验大小上限。")
    return info.st_size


def load_model(path: str) -> collections.abc.Mapping:
    try:
        import torch
    except Exception as exc:
        raise ValidationError("当前 RVC Python 未安装 PyTorch，无法安全校验模型。") from exc
    try:
        with open(path, "rb") as handle:
            loaded = torch.load(handle, map_location="cpu", weights_only=True)
    except TypeError as exc:
        raise ValidationError("当前 PyTorch 不支持只读安全加载，请升级 RVC Python 环境。") from exc
    except Exception as exc:
        raise ValidationError("模型文件无法按 PyTorch 安全格式读取。") from exc
    if not isinstance(loaded, collections.abc.Mapping):
        raise ValidationError("模型文件顶层不是有效的 RVC 检查点。")
    return loaded


def inspect_archive(path: str) -> None:
    try:
        with open(path, "rb") as handle:
            is_archive = zipfile.is_zipfile(handle)
    except OSError as exc:
        raise ValidationError("模型文件无法读取。") from exc
    if not is_archive:
        return
    try:
        with zipfile.ZipFile(path, "r") as archive:
            entries = archive.infolist()
            uncompressed = sum(max(0, entry.file_size) for entry in entries)
    except Exception as exc:
        raise ValidationError("模型文件归档结构损坏或不受支持。") from exc
    if len(entries) > MAX_MODEL_ARCHIVE_ENTRIES:
        raise ValidationError("模型文件归档包含过多条目。")
    if uncompressed > MAX_MODEL_UNCOMPRESSED_BYTES:
        raise ValidationError("模型文件解压后的体积超过安全上限。")


def tensor_shape(value: object) -> tuple[int, ...] | None:
    shape = getattr(value, "shape", None)
    if shape is None:
        return None
    try:
        result = tuple(int(part) for part in shape)
    except Exception:
        return None
    return result if all(part >= 0 for part in result) else None


def looks_like_state_dict(value: object) -> bool:
    if not isinstance(value, collections.abc.Mapping) or not value:
        return False
    keys = list(value.keys())[:2000]
    string_keys = [key for key in keys if isinstance(key, str)]
    if len(string_keys) != len(keys):
        return False
    lowered = [key.lower() for key in string_keys]
    return (
        "emb_g.weight" in lowered
        or any(key.endswith(".emb_g.weight") for key in lowered)
        or any("enc_p" in key for key in lowered)
    )


def find_state_dict(root: collections.abc.Mapping) -> collections.abc.Mapping:
    candidates: list[object] = []
    for key in ("weight", "model", "state_dict", "model_state_dict"):
        if key in root:
            candidates.append(root[key])
    candidates.append(root)
    for candidate in candidates:
        if looks_like_state_dict(candidate):
            return candidate
    raise ValidationError("模型文件缺少可识别的 RVC 权重字典。")


def find_embedding_weight(
    state: collections.abc.Mapping,
    root: collections.abc.Mapping,
) -> tuple[tuple[int, ...], int]:
    for mapping in (state, root):
        for key, value in mapping.items():
            if not isinstance(key, str):
                continue
            lowered = key.lower()
            if lowered == "emb_g.weight" or lowered.endswith(".emb_g.weight"):
                shape = tensor_shape(value)
                if shape is None:
                    break
                return shape, 0
    raise ValidationError("模型文件缺少说话人嵌入权重 emb_g.weight。")


def parse_rate(value: object) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value in VALID_SAMPLE_RATES else None
    if isinstance(value, str):
        cleaned = value.strip().lower()
        if cleaned.endswith("k"):
            try:
                return int(float(cleaned[:-1]) * 1000)
            except ValueError:
                return None
        try:
            rate = int(cleaned)
            return rate if rate in VALID_SAMPLE_RATES else None
        except ValueError:
            return None
    return None


def config_values(config: object) -> tuple[int | None, int | None]:
    expected_dim: int | None = None
    sampling_rate: int | None = None
    if isinstance(config, (list, tuple)):
        if len(config) >= 5 and isinstance(config[4], int) and not isinstance(config[4], bool):
            if 1 <= config[4] <= 4096:
                expected_dim = config[4]
        if config:
            rate = parse_rate(config[-1])
            if rate is not None:
                sampling_rate = rate
    elif isinstance(config, collections.abc.Mapping):
        for key in ("content_vec_dim", "index_dim", "embedding_dim"):
            value = config.get(key)
            if isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= 4096:
                expected_dim = value
                break
        rate = parse_rate(config.get("sampling_rate") or config.get("sample_rate"))
        if rate is not None:
            sampling_rate = rate
    return expected_dim, sampling_rate


def inspect_model(path: str) -> dict[str, object]:
    require_regular_file(path, "模型文件", MAX_MODEL_BYTES)
    inspect_archive(path)
    root = load_model(path)
    state = find_state_dict(root)
    if len(state) < 50 or len(state) > 100000:
        raise ValidationError("模型权重数量不符合 RVC 检查点结构。")

    tensor_count = 0
    for key in list(state.keys())[:2000]:
        value = state[key]
        if tensor_shape(value) is not None:
            tensor_count += 1
        elif not isinstance(key, str):
            raise ValidationError("模型权重字典包含无效键类型。")
    if tensor_count < 50:
        raise ValidationError("模型权重字典缺少足够的张量结构。")

    lowered_keys = [key.lower() for key in state.keys() if isinstance(key, str)]
    if not any("enc_p" in key for key in lowered_keys):
        raise ValidationError("模型缺少 RVC 编码器权重 enc_p。")
    if not any("flow" in key for key in lowered_keys):
        raise ValidationError("模型缺少 RVC 流模型权重 flow。")
    if not any(key.startswith("dec") or ".dec." in key for key in lowered_keys):
        raise ValidationError("模型缺少 RVC 解码器权重 dec。")

    expected_dim, config_rate = config_values(root.get("config"))
    version_value = root.get("version")
    if isinstance(version_value, str) and version_value.strip().lower() in VALID_VERSIONS:
        version = version_value.strip().lower()
    elif version_value is None and expected_dim in (256, 768):
        # Older exported checkpoints predate the explicit version field.
        version = "v1" if expected_dim == 256 else "v2"
    else:
        raise ValidationError("模型缺少受支持的 RVC version（v1 或 v2）。")

    f0_value = root.get("f0", 0)
    if isinstance(f0_value, str) and f0_value.strip() in ("0", "1"):
        f0_value = int(f0_value.strip())
    if f0_value not in (0, 1, False, True):
        raise ValidationError("模型缺少受支持的 f0 标记。")
    has_pitch = bool(f0_value)

    if expected_dim is None:
        expected_dim = 256 if version == "v1" else 768

    rate = parse_rate(root.get("sr"))
    if rate is None:
        rate = config_rate
    if rate is None:
        raise ValidationError("模型采样率必须是 32 kHz、40 kHz 或 48 kHz。")
    if config_rate is not None and config_rate != rate:
        raise ValidationError("模型采样率字段与配置不一致。")

    embedding_shape, _ = find_embedding_weight(state, root)
    if len(embedding_shape) != 2 or embedding_shape[0] < 1 or embedding_shape[0] > 10000:
        raise ValidationError("模型说话人嵌入形状无效。")
    if embedding_shape[1] != 256:
        raise ValidationError("模型说话人嵌入维度不是 RVC 支持的 256。")

    return {
        "version": version,
        "sampleRateHz": rate,
        "hasPitch": has_pitch,
        "expectedIndexDimension": expected_dim,
        "speakerCount": embedding_shape[0],
        "tensorCount": len(state),
    }


def inspect_index(path: str) -> dict[str, int]:
    require_regular_file(path, "索引文件", MAX_INDEX_BYTES)
    try:
        import faiss
        import numpy as np
    except Exception as exc:
        raise ValidationError("当前 RVC Python 未安装 FAISS/NumPy，无法校验索引文件。") from exc
    try:
        with open(path, "rb") as handle:
            blob = handle.read()
        array = np.frombuffer(blob, dtype=np.uint8)
        index = faiss.deserialize_index(array)
        dimension = int(index.d)
        vectors = int(index.ntotal)
    except Exception as exc:
        raise ValidationError("索引文件无法按 FAISS 格式读取。") from exc
    if dimension < 1 or dimension > 4096:
        raise ValidationError("索引向量维度无效。")
    if vectors < 1 or vectors > 100000000:
        raise ValidationError("索引不包含有效的向量记录。")
    return {"dimension": dimension, "vectors": vectors}


def main(argv: list[str]) -> int:
    if len(argv) not in (2, 4):
        raise ValidationError("校验参数无效。")
    model_path = argv[1]
    index_path: str | None = None
    if len(argv) == 4:
        if argv[2] != "--index":
            raise ValidationError("校验参数无效。")
        index_path = argv[3]

    model = inspect_model(model_path)
    result: dict[str, object] = dict(model)
    if index_path is not None:
        index = inspect_index(index_path)
        if index["dimension"] != model["expectedIndexDimension"]:
            raise ValidationError(
                f"索引维度 {index['dimension']} 与模型内容维度 "
                f"{model['expectedIndexDimension']} 不一致。"
            )
        result["indexDimension"] = index["dimension"]
        result["indexVectors"] = index["vectors"]
    result["format"] = "whale-song-rvc-import-validation-v1"
    print(MARKER + json.dumps(result, ensure_ascii=True, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv))
    except ValidationError as error:
        print(ERROR_MARKER + str(error), file=sys.stderr)
        raise SystemExit(2)
    except Exception:
        print(ERROR_MARKER + "模型或索引校验失败。", file=sys.stderr)
        raise SystemExit(3)
