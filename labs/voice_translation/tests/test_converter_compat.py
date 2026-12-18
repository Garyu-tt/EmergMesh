"""Guard the task-local M2M100 converter shim without importing model runtimes."""
from __future__ import annotations

import ast
import copy
import json
import math
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

from labs.voice_translation.deploy import fetch_runtime_models as bootstrap


def converter_function():
    # Execute the exact function shipped to the isolated converter, but never
    # its model imports, child job, native conversion or hardware inspection.
    tree = ast.parse(bootstrap.CONVERTER_CODE)
    functions = [node for node in tree.body if isinstance(node, ast.FunctionDef)
                 and node.name == "apply_m2m100_embed_scale_compat"]
    if len(functions) != 1:
        raise AssertionError("expected one compatibility implementation")
    scope = {"math": math}
    exec(compile(ast.Module(body=functions, type_ignores=[]), "<converter-function>", "exec"), scope)
    return scope[functions[0].name]


def model_fixture():
    def forward(self, index):
        return self.weight[index] * self.embed_scale

    embedding_type = type("M2M100ScaledWordEmbedding", (), {"forward": forward})
    modules = {}
    for name in ("encoder", "decoder"):
        embedding = embedding_type()
        embedding.embed_scale = 32.0
        embedding.weight = [0.125, -0.25, 0.5]
        module = type("M2M100" + name.capitalize(), (), {})()
        module.embed_tokens = embedding
        modules[name] = module
    model = type("M2M100ForConditionalGeneration", (), {})()
    model.config = SimpleNamespace(model_type="m2m_100", d_model=1024, scale_embedding=True)
    model.model = SimpleNamespace(**modules)
    return model


VERSIONS = {"ctranslate2": "4.4.0", "torch": "2.7.1+cu118", "transformers": "4.53.3"}


class ConverterCompatibilityTests(unittest.TestCase):
    def setUp(self):
        self.apply = converter_function()

    def apply_reviewed(self, model, **kwargs):
        params = dict(requested=bootstrap.M2M100_COMPAT_ID, versions=dict(VERSIONS),
                      source_repo=bootstrap.M2M100_COMPAT_REPO,
                      source_revision=bootstrap.M2M100_COMPAT_REVISION)
        params.update(kwargs)
        return self.apply(model, **params)

    def test_ct2_raw_weight_scale_matches_original_forward_without_changing_weights(self):
        model = model_fixture()
        before = []
        for module in (model.model.encoder, model.model.decoder):
            embedding = module.embed_tokens
            before.append((embedding.weight, list(embedding.weight), embedding.forward.__func__,
                           [embedding.forward(i) for i in range(len(embedding.weight))]))
        report = self.apply_reviewed(model)
        for module, (weight, values, forward, expected) in zip(
                (model.model.encoder, model.model.decoder), before):
            self.assertIs(module.embed_tokens.weight, weight)
            self.assertEqual(module.embed_tokens.weight, values)
            self.assertIs(module.embed_tokens.forward.__func__, forward)
            self.assertNotIn("embed_scale", vars(type(module)))
            self.assertEqual(module.embed_scale, 32.0)
            # CT2's ModelLoader copies .weight, then applies the exported scale.
            # Calling HF's already-scaled forward here would incorrectly double it.
            self.assertEqual([x * module.embed_scale for x in weight], expected)
            self.assertEqual([module.embed_tokens.forward(i) for i in range(len(weight))], expected)
        self.assertFalse(report["weights_modified"])
        self.assertFalse(report["forward_replaced"])
        self.assertEqual([entry["added"] for entry in report["aliases"]], [True, True])

    def test_non_opted_in_models_are_not_inspected_or_changed(self):
        class NoModelAccess:
            def __getattribute__(self, _name):
                raise AssertionError("unrequested compatibility inspected the model")

        self.assertIsNone(self.apply(NoModelAccess(), None, {}, None, None))

    def test_source_runtime_and_model_guards_reject_before_mutation(self):
        cases = [
            {"requested": "other"},
            {"source_repo": "other/model"},
            {"source_revision": "0" * 40},
            {"versions": {**VERSIONS, "transformers": "4.46.3"}},
            {"versions": {**VERSIONS, "ctranslate2": "4.6.0"}},
            {"versions": {**VERSIONS, "torch": "2.7.1+cu128"}},
        ]
        for changes in cases:
            with self.subTest(changes=changes):
                model = model_fixture()
                with self.assertRaises(RuntimeError):
                    self.apply_reviewed(model, **changes)
                self.assertFalse(hasattr(model.model.encoder, "embed_scale"))
                self.assertFalse(hasattr(model.model.decoder, "embed_scale"))
        for attribute, invalid in (("model_type", "marian"), ("d_model", 2048), ("scale_embedding", False)):
            with self.subTest(attribute=attribute):
                model = model_fixture()
                setattr(model.config, attribute, invalid)
                with self.assertRaises(RuntimeError):
                    self.apply_reviewed(model)
                self.assertFalse(hasattr(model.model.encoder, "embed_scale"))

    def test_invalid_decoder_cannot_leave_encoder_partly_patched(self):
        for bad_scale in (1.0, float("nan"), True):
            with self.subTest(bad_scale=bad_scale):
                model = model_fixture()
                model.model.decoder.embed_tokens.embed_scale = bad_scale
                with self.assertRaises(RuntimeError):
                    self.apply_reviewed(model)
                self.assertFalse(hasattr(model.model.encoder, "embed_scale"))
                self.assertFalse(hasattr(model.model.decoder, "embed_scale"))
        model = model_fixture()
        model.model.decoder.embed_tokens = SimpleNamespace(embed_scale=32.0)
        with self.assertRaisesRegex(RuntimeError, "layout"):
            self.apply_reviewed(model)
        self.assertFalse(hasattr(model.model.encoder, "embed_scale"))

    def test_matching_alias_is_idempotent_but_conflict_is_never_overwritten(self):
        model = model_fixture()
        self.apply_reviewed(model)
        report = self.apply_reviewed(model)
        self.assertEqual([entry["added"] for entry in report["aliases"]], [False, False])
        conflict = model_fixture()
        conflict.model.decoder.embed_scale = 1.0
        with self.assertRaisesRegex(RuntimeError, "conflicts"):
            self.apply_reviewed(conflict)
        self.assertEqual(conflict.model.decoder.embed_scale, 1.0)
        self.assertFalse(hasattr(conflict.model.encoder, "embed_scale"))

    def test_conversion_receipt_requires_compatibility_only_for_requested_model(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            out = root / "ct2"
            out.mkdir()
            weight = out / "model.bin"
            weight.write_bytes(b"not a model; receipt validation fixture")
            asset = {"repo": bootstrap.M2M100_COMPAT_REPO,
                     "revision": bootstrap.M2M100_COMPAT_REVISION,
                     "files": [], "converted_dir": "ct2"}
            record = {"source_fingerprint": bootstrap.source_fingerprint(asset),
                      "quantization": "int8", "device": "cpu", "versions": dict(VERSIONS),
                      "output_files": [{"path": "model.bin", "size": weight.stat().st_size,
                                        "sha256": bootstrap.digest(weight)}]}
            receipt = out / "emergmesh-conversion.json"
            receipt.write_text(json.dumps(record))
            self.assertTrue(bootstrap.verified_conversion(root, asset))
            asset["converter_compatibility"] = bootstrap.M2M100_COMPAT_ID
            with self.assertRaisesRegex(ValueError, "compatibility evidence"):
                bootstrap.verified_conversion(root, asset)
            record["converter_compatibility"] = self.apply_reviewed(model_fixture())
            receipt.write_text(json.dumps(record))
            self.assertTrue(bootstrap.verified_conversion(root, asset))
            # Compatibility metadata cannot bypass the existing file integrity gate.
            weight.write_bytes(b"altered")
            with self.assertRaisesRegex(ValueError, "integrity"):
                bootstrap.verified_conversion(root, asset)

    def test_report_wrong_scale_or_version_fails(self):
        asset = {"repo": bootstrap.M2M100_COMPAT_REPO,
                 "revision": bootstrap.M2M100_COMPAT_REVISION,
                 "converter_compatibility": bootstrap.M2M100_COMPAT_ID}
        report = self.apply_reviewed(model_fixture())
        self.assertIs(bootstrap.checked_compatibility_report(asset, report), report)
        modified = copy.deepcopy(report)
        modified["aliases"][1]["value"] = 1.0
        with self.assertRaises(ValueError):
            bootstrap.checked_compatibility_report(asset, modified)
        modified = copy.deepcopy(report)
        modified["versions"]["transformers"] = "4.46.3"
        with self.assertRaises(ValueError):
            bootstrap.checked_compatibility_report(asset, modified)


if __name__ == "__main__":
    unittest.main()
