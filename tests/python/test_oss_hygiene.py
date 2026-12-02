# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Unit tests for scripts/oss_hygiene.py."""

from __future__ import annotations

import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
import zlib
from pathlib import Path

import _support  # noqa: F401  (keeps git off the network for every test)

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = REPO_ROOT / "scripts" / "oss_hygiene.py"

spec = importlib.util.spec_from_file_location("oss_hygiene", SCRIPT_PATH)
assert spec is not None and spec.loader is not None
oss_hygiene = importlib.util.module_from_spec(spec)
sys.modules["oss_hygiene"] = oss_hygiene
spec.loader.exec_module(oss_hygiene)

APACHE_HEADER = """# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
"""


def seed_minimal_clean_repo(root: Path) -> None:
    (root / "LICENSE").write_text(
        "Apache License\nVersion 2.0, January 2004\nhttp://www.apache.org/licenses/\n",
        encoding="utf-8",
    )
    (root / "CONTRIBUTING.md").write_text(
        "# Contributing\n\n"
        "Sign the CLA at https://cla.developers.google.com/ before sending a PR.\n",
        encoding="utf-8",
    )
    (root / "README.md").write_text(
        "# Sample\n\n"
        "This is not an officially supported Google product.\n"
        "This project is not eligible for the Google Open Source Software "
        "Vulnerability Rewards Program.\n",
        encoding="utf-8",
    )


class OssHygieneTests(unittest.TestCase):
    def test_live_repository_is_clean(self) -> None:
        findings = oss_hygiene.scan_repository(REPO_ROOT)
        self.assertEqual(findings, [])

    def test_clean_temp_repo_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_minimal_clean_repo(root)
            (root / "tool.py").write_text(APACHE_HEADER + "\nVALUE = 1\n", encoding="utf-8")
            self.assertEqual(oss_hygiene.scan_repository(root), [])

    def test_catches_missing_apache_header(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_minimal_clean_repo(root)
            (root / "tool.py").write_text("VALUE = 1\n", encoding="utf-8")
            rules = {f.rule for f in oss_hygiene.scan_repository(root)}
            self.assertIn("missing-license-header", rules)

    def test_catches_modified_root_license(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_minimal_clean_repo(root)
            (root / "LICENSE").write_text(
                "Apache License\nVersion 2.0, January 2004\nCopyright 2026 Google LLC\n",
                encoding="utf-8",
            )
            rules = {f.rule for f in oss_hygiene.scan_repository(root)}
            self.assertIn("modified-license", rules)

    @staticmethod
    def _png(*chunks: tuple[bytes, bytes], tail: bytes = b"") -> bytes:
        """A PNG made of the given chunks, in order, with correct lengths and checksums."""
        out = b"\x89PNG\r\n\x1a\n"
        for kind, body in chunks:
            out += len(body).to_bytes(4, "big") + kind + body
            out += zlib.crc32(kind + body).to_bytes(4, "big")
        return out + tail

    _IHDR = (b"IHDR", b"\x00" * 13)
    _IDAT = (b"IDAT", b"\x00" * 16)
    _IEND = (b"IEND", b"")
    # The smallest picture the check accepts: a header, some image data and the end mark.
    _PNG_BYTES = _png.__func__(_IHDR, _IDAT, _IEND)

    def _findings_with_file(self, rel: str, data: bytes) -> list:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_minimal_clean_repo(root)
            target = root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            return oss_hygiene.scan_repository(root)

    def test_allows_a_png_in_the_docs_images_folder(self) -> None:
        self.assertEqual(self._findings_with_file("docs/images/board.png", self._PNG_BYTES), [])

    def test_a_png_outside_the_docs_images_folder_is_a_binary_artifact(self) -> None:
        for rel in (
            "board.png",
            "docs/board.png",
            "assets/images/board.png",
            "docs/images/more/board.png",
        ):
            with self.subTest(rel=rel):
                rules = {f.rule for f in self._findings_with_file(rel, self._PNG_BYTES)}
                self.assertEqual(rules, {"binary-artifact"})

    def test_other_binary_types_stay_blocked_in_the_docs_images_folder(self) -> None:
        for name in ("board.jpg", "board.webp", "board.pdf"):
            with self.subTest(name=name):
                rules = {f.rule for f in self._findings_with_file(f"docs/images/{name}", b"x")}
                self.assertEqual(rules, {"binary-artifact"})

    def test_a_png_over_the_size_limit_is_reported(self) -> None:
        limit = oss_hygiene.DOC_IMAGE_LIMIT_BYTES

        def sized(total: int) -> bytes:
            body = b"\x00" * (total - len(self._PNG_BYTES) + 16)
            return self._png(self._IHDR, (b"IDAT", body), self._IEND)

        self.assertEqual(len(sized(limit)), limit)
        self.assertEqual(self._findings_with_file("docs/images/board.png", sized(limit)), [])
        findings = self._findings_with_file("docs/images/board.png", sized(limit + 1))
        self.assertEqual([f.rule for f in findings], ["image-too-large"])
        self.assertEqual(findings[0].path, "docs/images/board.png")

    def test_a_png_with_text_or_camera_data_is_refused(self) -> None:
        for kind in (b"tEXt", b"zTXt", b"iTXt", b"eXIf"):
            with self.subTest(kind=kind):
                data = self._png(self._IHDR, (kind, b"Author\x00someone"), self._IDAT, self._IEND)
                findings = self._findings_with_file("docs/images/board.png", data)
                self.assertEqual([f.rule for f in findings], ["image-metadata"])
                self.assertIn(kind.decode(), findings[0].detail)

    def test_a_png_with_a_chunk_of_an_unknown_kind_is_refused(self) -> None:
        for kind in (b"tIME", b"iCCP", b"prVt"):
            with self.subTest(kind=kind):
                data = self._png(self._IHDR, (kind, b"x"), self._IDAT, self._IEND)
                rules = [f.rule for f in self._findings_with_file("docs/images/board.png", data)]
                self.assertEqual(rules, ["image-metadata"])

    def test_the_chunks_that_hold_the_picture_are_allowed(self) -> None:
        extra = [(k, b"\x00") for k in (b"PLTE", b"tRNS", b"gAMA", b"cHRM", b"sRGB", b"sBIT")]
        extra += [(b"bKGD", b"\x00"), (b"pHYs", b"\x00" * 9)]
        data = self._png(self._IHDR, *extra, self._IDAT, self._IDAT, self._IEND)
        self.assertEqual(self._findings_with_file("docs/images/board.png", data), [])

    def test_data_after_the_end_of_the_image_is_refused(self) -> None:
        data = self._png(self._IHDR, self._IDAT, self._IEND, tail=b"a private name")
        rules = [f.rule for f in self._findings_with_file("docs/images/board.png", data)]
        self.assertEqual(rules, ["image-metadata"])

    def test_a_file_that_is_not_a_readable_png_is_refused(self) -> None:
        whole = self._png(self._IHDR, self._IDAT, self._IEND)
        cases = {
            "not a png": b"GIF89a" + b"\x00" * 40,
            "empty": b"",
            "cut short": whole[:-6],
            "no end mark": self._png(self._IHDR, self._IDAT),
            "chunk longer than the file": whole[:8] + (10_000).to_bytes(4, "big") + whole[12:],
        }
        for name, data in cases.items():
            with self.subTest(name=name):
                rules = [f.rule for f in self._findings_with_file("docs/images/board.png", data)]
                self.assertEqual(rules, ["image-unreadable"])

    def test_the_repository_screenshots_hold_only_picture_data(self) -> None:
        images = sorted((REPO_ROOT / "docs" / "images").glob("*.png"))
        self.assertTrue(images)
        for image in images:
            with self.subTest(image=image.name):
                self.assertIsNone(oss_hygiene.png_problem(image.read_bytes()))

    @staticmethod
    def _gif_subblocks(payload: bytes) -> bytes:
        out = bytearray()
        for i in range(0, len(payload), 255):
            chunk = payload[i : i + 255]
            out.append(len(chunk))
            out.extend(chunk)
        out.append(0)
        return bytes(out)

    @classmethod
    def _gif_frame(cls, *, lct: bytes = b"", image_data: bytes = b"\x44\x01") -> bytes:
        img_packed = 0x80 if lct else 0x00
        if lct:
            entries = len(lct) // 3
            n = (entries.bit_length() - 1) - 1
            img_packed = 0x80 | max(0, n)
        return (
            b"\x2c\x00\x00\x00\x00\x01\x00\x01\x00"
            + bytes([img_packed])
            + lct
            + bytes([2])
            + cls._gif_subblocks(image_data)
        )

    @classmethod
    def _gif(
        cls,
        *,
        header: bytes = b"GIF89a",
        gct: bytes = b"\x00\x00\x00\xff\xff\xff",
        blocks: tuple[bytes, ...] | None = None,
        lct: bytes = b"",
        image_data: bytes = b"\x44\x01",
        include_image: bool = True,
        trailer: bytes = b"\x3b",
        tail: bytes = b"",
    ) -> bytes:
        """Build a synthetic GIF byte stream from blocks for hygiene tests."""
        packed = 0x80 if gct else 0x00
        if gct:
            # Find power-of-two table size (2..256 entries -> 3 * 2^(n+1) bytes).
            entries = len(gct) // 3
            n = (entries.bit_length() - 1) - 1
            packed = 0x80 | max(0, n)
        lsd = b"\x01\x00\x01\x00" + bytes([packed, 0, 0])
        out = bytearray(header + lsd + gct)
        if blocks is not None:
            for blk in blocks:
                out.extend(blk)
        if include_image:
            out.extend(cls._gif_frame(lct=lct, image_data=image_data))
        out.extend(trailer)
        out.extend(tail)
        return bytes(out)

    _GIF_LOOP_BLOCK = b"\x21\xff\x0bNETSCAPE2.0\x03\x01\x00\x00\x00"
    _GIF_GCE_BLOCK = b"\x21\xf9\x04\x00\x0a\x00\x00\x00"

    def test_allows_a_gif_in_the_docs_images_folder(self) -> None:
        marker_bytes = b"\x21\xfe\x3b\x21\xff\x2c"
        loop_nonzero = b"\x21\xff\x0bNETSCAPE2.0\x03\x01\x3b\x21\x00"
        gce_marker_delay = b"\x21\xf9\x04\x00\x3b\x2c\x00\x00"
        animated_3_frames = (
            self._GIF_LOOP_BLOCK,
            self._GIF_GCE_BLOCK,
            self._gif_frame(),
            self._GIF_GCE_BLOCK,
            self._gif_frame(),
            self._GIF_GCE_BLOCK,
        )
        for name, data in (
            ("gif87a_minimal", self._gif(header=b"GIF87a")),
            (
                "gif89a_with_gce_and_loop",
                self._gif(blocks=(self._GIF_LOOP_BLOCK, self._GIF_GCE_BLOCK)),
            ),
            (
                "gif89a_with_4_entry_gct_and_8_entry_lct",
                self._gif(
                    gct=b"\x01\x02\x03" * 4,
                    blocks=(self._GIF_LOOP_BLOCK, self._GIF_GCE_BLOCK),
                    lct=b"\x11\x22\x33" * 8,
                ),
            ),
            (
                "gif89a_with_256_entry_gct",
                self._gif(
                    gct=b"\x00\x01\x02" * 256,
                    blocks=(self._GIF_LOOP_BLOCK, self._GIF_GCE_BLOCK),
                ),
            ),
            ("gif89a_no_global_color_table", self._gif(gct=b"", lct=b"\x00\x00\x00\xff\xff\xff")),
            ("gif89a_animated_three_frames", self._gif(blocks=animated_3_frames)),
            (
                "gif89a_marker_like_bytes_in_data",
                self._gif(
                    gct=marker_bytes,
                    blocks=(loop_nonzero, gce_marker_delay),
                    image_data=marker_bytes,
                ),
            ),
        ):
            with self.subTest(name=name):
                self.assertEqual(self._findings_with_file("docs/images/board.gif", data), [])

    def test_a_gif_outside_the_docs_images_folder_is_a_binary_artifact(self) -> None:
        gif_bytes = self._gif(blocks=(self._GIF_LOOP_BLOCK,))
        for rel in (
            "board.gif",
            "docs/board.gif",
            "assets/images/board.gif",
            "docs/images/more/board.gif",
        ):
            with self.subTest(rel=rel):
                rules = {f.rule for f in self._findings_with_file(rel, gif_bytes)}
                self.assertEqual(rules, {"binary-artifact"})

    def test_a_gif_over_the_size_limit_is_refused_before_parsing(self) -> None:
        limit = 3_000_000
        base = self._gif(blocks=(self._GIF_LOOP_BLOCK,), image_data=b"")

        def sized_gif(total: int) -> bytes:
            pad = total - len(base)
            # Each 255-byte sub-block adds 256 bytes (1 length byte + 255 payload bytes).
            chunks: list[bytes] = []
            while pad > 257:
                chunks.append(b"\xff" + b"\x00" * 255)
                pad -= 256
            if pad == 257:
                chunks.append(b"\xfe" + b"\x00" * 254)
                chunks.append(b"\x01\x00")
            elif pad >= 2:
                chunks.append(bytes([pad - 1]) + b"\x00" * (pad - 1))
            elif pad != 0:
                raise AssertionError(f"unexpected remainder {pad}")
            # Splice padded sub-blocks right before the sub-block terminator and trailer.
            return base[:-2] + b"".join(chunks) + base[-2:]

        at_limit = sized_gif(limit)
        over_limit = sized_gif(limit + 1)
        self.assertEqual(len(at_limit), limit)
        self.assertEqual(len(over_limit), limit + 1)
        self.assertEqual(self._findings_with_file("docs/images/board.gif", at_limit), [])

        findings = self._findings_with_file("docs/images/board.gif", over_limit)
        self.assertEqual([f.rule for f in findings], ["image-too-large"])
        self.assertEqual(findings[0].path, "docs/images/board.gif")

        # Limit is checked before parsing: even unparseable bytes > 3 MB report image-too-large.
        corrupt_over_limit = b"not-a-gif" + (b"\x00" * (limit + 1 - 9))
        self.assertEqual(len(corrupt_over_limit), limit + 1)
        corrupt_findings = self._findings_with_file("docs/images/board.gif", corrupt_over_limit)
        self.assertEqual([f.rule for f in corrupt_findings], ["image-too-large"])

    def test_png_and_gif_keep_their_separate_size_limits(self) -> None:
        # Literal 1,000,001 bytes: PNG is refused at 1 MB while GIF passes under 3 MB.
        png_base = self._PNG_BYTES
        png_over = self._png(
            self._IHDR,
            (b"IDAT", b"\x00" * (1_000_001 - len(png_base) + 16)),
            self._IEND,
        )
        self.assertEqual(len(png_over), 1_000_001)
        png_rules = [f.rule for f in self._findings_with_file("docs/images/board.png", png_over)]
        self.assertEqual(png_rules, ["image-too-large"])

        gif_base = self._gif(blocks=(self._GIF_LOOP_BLOCK,), image_data=b"")
        pad = 1_000_001 - len(gif_base)
        chunks: list[bytes] = []
        while pad > 257:
            chunks.append(b"\xff" + b"\x00" * 255)
            pad -= 256
        chunks.append(bytes([pad - 1]) + b"\x00" * (pad - 1))
        gif_1mb_plus_1 = gif_base[:-2] + b"".join(chunks) + gif_base[-2:]
        self.assertEqual(len(gif_1mb_plus_1), 1_000_001)
        self.assertEqual(self._findings_with_file("docs/images/board.gif", gif_1mb_plus_1), [])

    def test_a_gif_with_disallowed_blocks_or_trailing_bytes_is_refused(self) -> None:
        comment_ext = b"\x21\xfe" + self._gif_subblocks(b"made by internal tool")
        plain_text_ext = b"\x21\x01" + b"\x0c" + (b"\x00" * 12) + self._gif_subblocks(b"hello")
        other_app_ext = b"\x21\xff\x0bXMP DataXMP" + self._gif_subblocks(b"<xmp/>")
        unknown_ext = b"\x21\x42" + self._gif_subblocks(b"secret")
        gce_extra_subblock = b"\x21\xf9\x04\x00\x0a\x00\x00\x06secret\x00"
        bad_loop_len = b"\x21\xff\x0aNETSCAPE2." + b"\x03\x01\x00\x00\x00"
        bad_loop_sublen = b"\x21\xff\x0bNETSCAPE2.0\x04\x01\x00\x00\x00\x00"
        bad_loop_subidx = b"\x21\xff\x0bNETSCAPE2.0\x03\x02\x00\x00\x00"
        bad_loop_extra_sub = b"\x21\xff\x0bNETSCAPE2.0\x03\x01\x00\x00\x01\x00\x00"

        cases = {
            "comment block": self._gif(blocks=(comment_ext,)),
            "plain-text block": self._gif(blocks=(plain_text_ext,)),
            "unknown application block": self._gif(blocks=(other_app_ext,)),
            "unknown extension block": self._gif(blocks=(unknown_ext,)),
            "gce with extra sub-block": self._gif(blocks=(gce_extra_subblock,)),
            "malformed loop app length": self._gif(blocks=(bad_loop_len,)),
            "malformed loop sub-block length": self._gif(blocks=(bad_loop_sublen,)),
            "malformed loop sub-block index": self._gif(blocks=(bad_loop_subidx,)),
            "loop block with extra sub-block": self._gif(blocks=(bad_loop_extra_sub,)),
            "second loop block": self._gif(blocks=(self._GIF_LOOP_BLOCK, self._GIF_LOOP_BLOCK)),
            "bytes after end marker": self._gif(tail=b"private-note"),
            "second end marker after end": self._gif(tail=b"\x3b"),
            "trailing bytes ending in 0x3b": self._gif(tail=b"note;"),
            "gif87a comment block": self._gif(header=b"GIF87a", blocks=(comment_ext,)),
            "gif87a unknown app block": self._gif(header=b"GIF87a", blocks=(other_app_ext,)),
            "gif87a trailing bytes": self._gif(header=b"GIF87a", tail=b"note;"),
        }
        for name, data in cases.items():
            with self.subTest(name=name):
                rules = [f.rule for f in self._findings_with_file("docs/images/board.gif", data)]
                self.assertEqual(rules, ["image-metadata"])

    def test_a_file_named_gif_that_is_not_a_valid_gif_is_refused(self) -> None:
        valid = self._gif(blocks=(self._GIF_LOOP_BLOCK, self._GIF_GCE_BLOCK))
        valid87 = self._gif(header=b"GIF87a")
        bad_img_subblock = (
            self._gif(include_image=False, trailer=b"")
            + b"\x2c\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x50\x00\x3b"
        )
        bad_gce_subblock = self._gif(
            blocks=(b"\x21\xf9\x04\x00",), include_image=False, trailer=b""
        )
        bad_gce_size = self._gif(blocks=(b"\x21\xf9\x05\x00\x00\x00\x00\x00\x00",))
        bad_loop_subblock_eof = (
            self._gif(include_image=False, trailer=b"") + b"\x21\xff\x0bNETSCAPE2.0\x50\x00\x3b"
        )
        # Lying GCT sizes: packed says 8 entries (24 bytes) with only 6 bytes present,
        # and packed says 2 entries (6 bytes) with 12 bytes present (extra 6 bytes hit parser).
        gct_claims_more = b"GIF89a\x01\x00\x01\x00\x82\x00\x00" + (b"\x00" * 6) + b"\x3b"
        gct_claims_fewer = (
            b"GIF89a\x01\x00\x01\x00\x80\x00\x00"
            + (b"\x00" * 6)
            + b"\x11\x22\x33\x44\x55\x66"
            + self._gif_frame()
            + b"\x3b"
        )
        lct_claims_more = (
            self._gif(include_image=False, trailer=b"")
            + b"\x2c\x00\x00\x00\x00\x01\x00\x01\x00\x82"
            + (b"\x00" * 6)
            + b"\x02\x02\x44\x01\x00\x3b"
        )
        lct_claims_fewer = (
            self._gif(include_image=False, trailer=b"")
            + b"\x2c\x00\x00\x00\x00\x01\x00\x01\x00\x80"
            + (b"\x00" * 6)
            + b"\x11\x22\x33\x44\x55\x66"
            + b"\x02\x02\x44\x01\x00\x3b"
        )
        cases = {
            "not a gif (png)": self._PNG_BYTES,
            "not a gif (text)": b"x",
            "empty": b"",
            "bad version": b"GIF99a" + valid[6:],
            "gif87a truncated": valid87[:-1],
            "no end mark": self._gif(trailer=b""),
            "unknown block introducer": self._gif(blocks=(b"\x99",)),
            "image sub-block past EOF": bad_img_subblock,
            "extension truncated": bad_gce_subblock,
            "gce wrong block size": bad_gce_size,
            "loop sub-block past EOF": bad_loop_subblock_eof,
            "gct claims more entries than present": gct_claims_more,
            "gct claims fewer entries than present": gct_claims_fewer,
            "lct claims more entries than present": lct_claims_more,
            "lct claims fewer entries than present": lct_claims_fewer,
            "no image frames": self._gif(blocks=(self._GIF_LOOP_BLOCK,), include_image=False),
        }
        for name, data in cases.items():
            with self.subTest(name=name):
                rules = [f.rule for f in self._findings_with_file("docs/images/board.gif", data)]
                self.assertEqual(rules, ["image-unreadable"])

        # Every strict prefix of a full multi-frame GIF (with loop, GCE, and LCT) is refused.
        full = self._gif(
            blocks=(
                self._GIF_LOOP_BLOCK,
                self._GIF_GCE_BLOCK,
                self._gif_frame(lct=b"\x11\x22\x33" * 8),
                self._GIF_GCE_BLOCK,
            ),
        )
        for cut in range(len(full)):
            with self.subTest(cut=cut):
                rules = [
                    f.rule for f in self._findings_with_file("docs/images/board.gif", full[:cut])
                ]
                self.assertEqual(rules, ["image-unreadable"])

    def test_cli_exit_code_and_output_for_valid_and_refused_gif(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_minimal_clean_repo(root)
            gif_path = root / "docs" / "images" / "board.gif"
            gif_path.parent.mkdir(parents=True, exist_ok=True)
            gif_path.write_bytes(self._gif(blocks=(self._GIF_LOOP_BLOCK, self._GIF_GCE_BLOCK)))

            ok_proc = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), "--root", str(root)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(ok_proc.returncode, 0, ok_proc.stderr)
            self.assertIn("oss_hygiene: OK", ok_proc.stdout)

            comment_ext = b"\x21\xfe" + self._gif_subblocks(b"comment")
            gif_path.write_bytes(self._gif(blocks=(comment_ext,)))
            bad_proc = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), "--root", str(root)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(bad_proc.returncode, 1)
            self.assertIn("docs/images/board.gif", bad_proc.stderr)
            self.assertIn("image-metadata", bad_proc.stderr)

    def test_catches_internal_leaks_and_tokens(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_minimal_clean_repo(root)
            shortlink = "".join(("g", "o", "/internal-doc"))
            buglink = "".join(("b", "/123456789"))
            domain = "host." + "".join(("c", "o", "r", "p", ".goog"))
            email = "alice@" + "".join(("g", "o", "o", "g", "l", "e", ".com"))
            codename = "".join(("F", "a", "b", "l", "e"))
            fake_pat = "ghp_" + ("A" * 24)
            (root / "notes.md").write_text(
                f"See {shortlink} and {buglink} on {domain} "
                f"by {email} using {codename} ({fake_pat}).\n",
                encoding="utf-8",
            )
            rules = {f.rule for f in oss_hygiene.scan_repository(root)}
            self.assertIn("internal-shortlink", rules)
            self.assertIn("internal-domain", rules)
            self.assertIn("employee-email", rules)
            self.assertIn("internal-codename", rules)
            self.assertIn("credential-pattern", rules)

    def test_an_employee_address_is_allowed_in_the_root_code_of_conduct_only(self) -> None:
        # The code of conduct names who to write to. No other file may hold such an address.
        email = "steward@" + "".join(("g", "o", "o", "g", "l", "e", ".com"))
        line = f"Reports go to {email}.\n"
        for rel, allowed in (
            ("CODE_OF_CONDUCT.md", True),
            ("docs/CODE_OF_CONDUCT.md", False),
            ("code_of_conduct.md", False),
            ("CODE_OF_CONDUCT.md.txt", False),
            ("CONTRIBUTING.md", False),
            ("SECURITY.md", False),
        ):
            with self.subTest(rel=rel), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                seed_minimal_clean_repo(root)
                target = root / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                before = target.read_text(encoding="utf-8") if target.exists() else ""
                target.write_text(before + line, encoding="utf-8")
                rules = {f.rule for f in oss_hygiene.scan_repository(root)}
                self.assertEqual("employee-email" not in rules, allowed, rules)

    def test_the_other_rules_still_apply_inside_the_code_of_conduct(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_minimal_clean_repo(root)
            domain = "host." + "".join(("c", "o", "r", "p", ".goog"))
            (root / "CODE_OF_CONDUCT.md").write_text(f"See {domain}.\n", encoding="utf-8")
            self.assertIn("internal-domain", {f.rule for f in oss_hygiene.scan_repository(root)})

    def _rules_for_line(self, line: str) -> set[str]:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_minimal_clean_repo(root)
            (root / "notes.md").write_text(line + "\n", encoding="utf-8")
            return {f.rule for f in oss_hygiene.scan_repository(root)}

    def test_codename_rule_is_case_insensitive(self) -> None:
        for parts in (
            ("c", "a", "r", "b", "o", "n"),
            ("F", "A", "B", "L", "E"),
            ("j", "e", "t", "s", "k", "i"),
        ):
            word = "".join(parts)
            self.assertIn("internal-codename", self._rules_for_line(f"runs on {word} today"), word)

    def test_catches_unreleased_model_names_and_versions(self) -> None:
        gem = "".join(("g", "e", "m", "i", "n", "i"))
        opus = "".join(("o", "p", "u", "s"))
        sonnet = "".join(("S", "o", "n", "n", "e", "t"))
        hydro = "".join(("h", "y", "d", "r", "o", "g", "e", "n"))
        argon = "".join(("A", "r", "g", "o", "n"))
        samples = (
            "".join(("l", "a", "u", "n", "c", "h"))
            + "-"
            + "".join(("c", "a", "n", "d", "i", "d", "a", "t", "e")),
            "".join(("L", "a", "u", "n", "c", "h"))
            + " "
            + "".join(("C", "a", "n", "d", "i", "d", "a", "t", "e")),
        )
        for sample in samples:
            self.assertIn("unreleased-model", self._rules_for_line(f"model: {sample}"), sample)
        # Released public model names stay allowed.
        for allowed in (
            f"{gem}-2.5-pro",
            f"{gem}-3.8-flash",
            f"{gem}-4",
            f"{gem.capitalize()} 4 {argon}",
            f"{gem.capitalize()} 4 {hydro}",
            f"claude-{opus}-4-6",
            f"claude-{opus}-5",
            f"claude-{sonnet.lower()}-4-6",
            f"{sonnet} 5",
            "gpt-4o",
        ):
            self.assertEqual(self._rules_for_line(f"model: {allowed}"), set(), allowed)

    def test_catches_internal_tooling_and_hosts(self) -> None:
        samples = (
            ("c", "l", "o", "u", "d", "t", "o", "p"),
            ("g", "M", "a", "c"),
            ("G", "H", "O", "P"),
            ("o", "s", "p", "o", "-", "i", "n", "t", "e", "r", "n", "a", "l"),
            ("B", "u", "g", "a", "n", "i", "z", "e", "r"),
            ("C", "r", "i", "t", "i", "q", "u", "e"),
            ("C", "i", "t", "C"),
            ("s", "k", "i", "l", "l", "e", "v", "a", "l"),
            ("T", "a", "s", "k", "F", "l", "o", "w"),
            ("s", "e", "c", "-", "f", "e", "s", "t", "i", "v", "a", "l"),
        )
        for parts in samples:
            word = "".join(parts)
            self.assertIn("internal-tooling", self._rules_for_line(f"tracked in {word} here"), word)
        # Short tool names only match as whole words.
        self.assertEqual(self._rules_for_line("an explicitcase and a logmachine"), set())

    def test_review_tool_name_does_not_block_the_english_word(self) -> None:
        word = "".join(("c", "r", "i", "t", "i", "q", "u", "e"))
        # Lowercase prose is ordinary English and stays allowed.
        for allowed in (
            f"reviewers {word} the plan before work starts",
            f"a short {word} of the design",
            f"self-{word}s and {word}d drafts",
        ):
            self.assertEqual(self._rules_for_line(allowed), set(), allowed)
        # The capitalized tool name and host-style references are still caught.
        for leak in (
            f"mailed for review in {word.capitalize()} today",
            f"open {word}.example-host to see the change",
            f"see {word.upper()[0] + word[1:]}: change 12345",
        ):
            self.assertIn("internal-tooling", self._rules_for_line(leak), leak)

    def test_allows_js_word_boundary_regex_literals(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_minimal_clean_repo(root)
            js_header = APACHE_HEADER.replace("#", "//")
            (root / "sample.mjs").write_text(
                js_header + "\nexport const RE = /\\bPLAN_APPROVED\\b/gi;\n",
                encoding="utf-8",
            )
            self.assertEqual(oss_hygiene.scan_repository(root), [])

    def _init_git_repo(self, root: Path) -> dict[str, str]:
        """Initialize a clean temp git repository isolated from user git config."""
        home = root.parent / f"{root.name}-home"
        home.mkdir(exist_ok=True)
        env = {
            k: v
            for k, v in os.environ.items()
            if k not in {"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"}
        }
        env.update(
            HOME=str(home),
            XDG_CONFIG_HOME=str(home / "xdg"),
            GIT_CONFIG_NOSYSTEM="1",
            GIT_CONFIG_GLOBAL=os.devnull,
        )
        subprocess.run(
            ["git", "init", "-q", "-b", "main", str(root)],
            env=env,
            check=True,
            capture_output=True,
        )
        for args in (
            ("config", "user.email", "dev@example.com"),
            ("config", "user.name", "Dev User"),
            ("config", "commit.gpgsign", "false"),
            ("config", "core.quotePath", "true"),
        ):
            subprocess.run(
                ["git", "-C", str(root), *args], env=env, check=True, capture_output=True
            )
        seed_minimal_clean_repo(root)
        self._git_commit_all(root, env, "seed")
        return env

    @staticmethod
    def _git_commit_all(root: Path, env: dict[str, str], message: str) -> None:
        subprocess.run(
            ["git", "-C", str(root), "add", "-A"], env=env, check=True, capture_output=True
        )
        subprocess.run(
            ["git", "-C", str(root), "commit", "-q", "--no-verify", "-m", message],
            env=env,
            check=True,
            capture_output=True,
        )

    @staticmethod
    def _run_cli(root: Path) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SCRIPT_PATH), "--root", str(root)],
            capture_output=True,
            text=True,
            errors="surrogateescape",
            timeout=10,
            check=False,
        )

    def _assert_cli_failed(
        self, proc: subprocess.CompletedProcess[str], count: int, *needles: str
    ) -> None:
        self.assertEqual(proc.returncode, 1, proc.stderr)
        self.assertNotIn("Traceback", proc.stderr)
        self.assertIn(f"oss_hygiene: FAILED with {count} finding(s).", proc.stderr)
        for needle in needles:
            self.assertIn(needle, proc.stderr)

    def test_ac1_non_ascii_filenames_are_checked_by_all_applicable_rules(self) -> None:
        valid_gif = self._gif(blocks=(self._GIF_LOOP_BLOCK, self._GIF_GCE_BLOCK))
        bad_gif = self._gif(blocks=(b"\x21\xfe" + self._gif_subblocks(b"internal comment"),))
        codename = "".join(("F", "a", "b", "l", "e"))

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir()
            env = self._init_git_repo(root)

            doc_gif = root / "docs" / "images" / "béta.gif"
            doc_gif.parent.mkdir(parents=True, exist_ok=True)
            doc_gif.write_bytes(valid_gif)
            clean_py = root / "src" / "béta.py"
            clean_py.parent.mkdir(parents=True, exist_ok=True)
            clean_py.write_text(APACHE_HEADER + "\nVALUE = 1\n", encoding="utf-8")
            self._git_commit_all(root, env, "add clean non-ascii files")

            listed = set(oss_hygiene.list_repo_files(root))
            self.assertIn(doc_gif, listed)
            self.assertIn(clean_py, listed)
            self.assertEqual(oss_hygiene.scan_repository(root), [])
            ok_proc = self._run_cli(root)
            self.assertEqual(ok_proc.returncode, 0, ok_proc.stderr)
            self.assertIn("oss_hygiene: OK", ok_proc.stdout)

            # Corrupt doc GIF, disallowed GIF outside docs/images, missing header, leak, and
            # oversized SKILL.md / reference file with non-ASCII names must all be caught.
            doc_gif.write_bytes(bad_gif)
            src_gif = root / "src" / "béta.gif"
            src_gif.write_bytes(valid_gif)
            clean_py.write_text(f"VALUE = '{codename}'\n", encoding="utf-8")
            skill_md = root / "skills" / "démo" / "SKILL.md"
            ref_md = root / "skills" / "démo" / "references" / "rèf.md"
            ref_md.parent.mkdir(parents=True, exist_ok=True)
            over_limit = ("x" * 79 + "\n") * (oss_hygiene.SKILL_BODY_LIMIT_BYTES // 80 + 2)
            skill_md.write_text(over_limit, encoding="utf-8")
            ref_md.write_text(over_limit, encoding="utf-8")
            self._git_commit_all(root, env, "add non-ascii violations")

            findings = {(f.path, f.rule) for f in oss_hygiene.scan_repository(root)}
            self.assertEqual(
                findings,
                {
                    ("docs/images/béta.gif", "image-metadata"),
                    ("src/béta.gif", "binary-artifact"),
                    ("src/béta.py", "missing-license-header"),
                    ("src/béta.py", "internal-codename"),
                    ("skills/démo/SKILL.md", "skill-body-too-large"),
                    ("skills/démo/references/rèf.md", "skill-body-too-large"),
                },
            )
            self._assert_cli_failed(
                self._run_cli(root),
                6,
                "docs/images/béta.gif",
                "src/béta.gif",
                "src/béta.py",
                "skills/démo/SKILL.md",
            )

    def test_ac2_special_char_filenames_are_checked_by_all_applicable_rules(self) -> None:
        valid_gif = self._gif(blocks=(self._GIF_LOOP_BLOCK, self._GIF_GCE_BLOCK))
        bad_png = self._png(self._IHDR, (b"tEXt", b"Author\x00someone"), self._IDAT, self._IEND)
        codename = "".join(("F", "a", "b", "l", "e"))
        cases = (
            ("double-quote", 'a"b'),
            ("backslash", "a\\b"),
            ("space", "a b"),
            ("leading-space", " lead"),
            ("trailing-space", "trail "),
            ("newline", "line\nbreak"),
            ("carriage-return", "line\rbreak"),
        )
        for label, token in cases:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp) / "repo"
                root.mkdir()
                env = self._init_git_repo(root)

                doc_png = root / "docs" / "images" / f"{token}.png"
                doc_png.parent.mkdir(parents=True, exist_ok=True)
                doc_png.write_bytes(self._PNG_BYTES)
                clean_py = root / "src" / f"{token}.py"
                clean_py.parent.mkdir(parents=True, exist_ok=True)
                clean_py.write_text(APACHE_HEADER + "\nVALUE = 1\n", encoding="utf-8")
                self._git_commit_all(root, env, "add clean special-char files")

                listed = set(oss_hygiene.list_repo_files(root))
                self.assertIn(doc_png, listed)
                self.assertIn(clean_py, listed)
                self.assertEqual(oss_hygiene.scan_repository(root), [])

                doc_png.write_bytes(bad_png)
                src_gif = root / "src" / f"{token}.gif"
                src_gif.write_bytes(valid_gif)
                clean_py.write_text(f"VALUE = '{codename}'\n", encoding="utf-8")
                extless_note = root / "docs" / token
                extless_note.write_text(f"note {codename}\n", encoding="utf-8")
                skill_md = root / "skills" / f"s-{token}" / "SKILL.md"
                skill_md.parent.mkdir(parents=True, exist_ok=True)
                over_limit = ("x" * 79 + "\n") * (oss_hygiene.SKILL_BODY_LIMIT_BYTES // 80 + 2)
                skill_md.write_text(over_limit, encoding="utf-8")
                self._git_commit_all(root, env, "add special-char violations")

                findings = {(f.path, f.rule) for f in oss_hygiene.scan_repository(root)}
                self.assertEqual(
                    findings,
                    {
                        (f"docs/images/{token}.png", "image-metadata"),
                        (f"docs/{token}", "internal-codename"),
                        (f"src/{token}.gif", "binary-artifact"),
                        (f"src/{token}.py", "missing-license-header"),
                        (f"src/{token}.py", "internal-codename"),
                        (f"skills/s-{token}/SKILL.md", "skill-body-too-large"),
                    },
                )
                self._assert_cli_failed(
                    self._run_cli(root),
                    6,
                    "image-metadata",
                    "binary-artifact",
                    "missing-license-header",
                    "skill-body-too-large",
                )

        # Raw non-UTF-8 filename bytes must be scanned and printed without UnicodeEncodeError.
        if sys.platform.startswith("linux"):
            raw_name = os.fsdecode(b"bad\x80name.py")
            with self.subTest(case="non-utf8-bytes"), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp) / "repo"
                root.mkdir()
                env = self._init_git_repo(root)
                raw_file = root / "src" / raw_name
                raw_file.parent.mkdir(parents=True, exist_ok=True)
                raw_file.write_text("VALUE = 1\n", encoding="utf-8")
                self._git_commit_all(root, env, "add non-utf8 filename")

                findings = oss_hygiene.scan_repository(root)
                self.assertEqual(
                    [(f.path, f.rule) for f in findings],
                    [(f"src/{raw_name}", "missing-license-header")],
                )
                raw_proc = subprocess.run(
                    [sys.executable, str(SCRIPT_PATH), "--root", str(root)],
                    capture_output=True,
                    timeout=10,
                    check=False,
                )
                self.assertEqual(raw_proc.returncode, 1)
                stderr_text = raw_proc.stderr.decode("utf-8", errors="replace")
                self.assertNotIn("Traceback", stderr_text)
                self.assertIn("oss_hygiene: FAILED with 1 finding(s).", stderr_text)
                self.assertIn("missing-license-header", stderr_text)

    def test_ac3_unreadable_and_non_regular_tracked_paths_are_reported(self) -> None:
        with self.subTest(case="git-broken-deleted-replaced"), tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir()
            env = self._init_git_repo(root)

            # 1. Broken non-binary symlink and symlink loop committed to git.
            broken = root / "docs" / "broken.md"
            broken.parent.mkdir(parents=True, exist_ok=True)
            broken.symlink_to("missing-target.md")
            (root / "docs" / "loop_a.md").symlink_to("loop_b.md")
            (root / "docs" / "loop_b.md").symlink_to("loop_a.md")

            # 2. Tracked file later deleted from the working tree without `git rm`.
            deleted = root / "src" / "deleted.py"
            deleted.parent.mkdir(parents=True, exist_ok=True)
            deleted.write_text(APACHE_HEADER + "\n", encoding="utf-8")

            # 3. Tracked file later replaced by a directory in the working tree.
            replaced = root / "src" / "replaced.txt"
            replaced.write_text("ok\n", encoding="utf-8")

            self._git_commit_all(root, env, "seed tracked entries")

            deleted.unlink()
            replaced.unlink()
            replaced.mkdir()

            expected = {
                ("docs/broken.md", "broken-symlink"),
                ("docs/loop_a.md", "broken-symlink"),
                ("docs/loop_b.md", "broken-symlink"),
                ("src/deleted.py", "unreadable-file"),
                ("src/replaced.txt", "non-regular-file"),
            }
            findings = {(f.path, f.rule) for f in oss_hygiene.scan_repository(root)}
            self.assertEqual(findings, expected)
            self._assert_cli_failed(
                self._run_cli(root),
                5,
                "docs/broken.md",
                "src/deleted.py",
                "src/replaced.txt",
            )

        # 4. Non-regular FIFO in a non-git directory walk (git ls-files ignores untracked FIFOs).
        if hasattr(os, "mkfifo"):
            with self.subTest(case="non-git-fifo"), tempfile.TemporaryDirectory() as tmp:
                non_git_root = Path(tmp) / "plain"
                non_git_root.mkdir()
                seed_minimal_clean_repo(non_git_root)
                os.mkfifo(non_git_root / "pipe.txt")
                findings = {(f.path, f.rule) for f in oss_hygiene.scan_repository(non_git_root)}
                self.assertEqual(findings, {("pipe.txt", "non-regular-file")})
                self._assert_cli_failed(
                    self._run_cli(non_git_root), 1, "pipe.txt", "non-regular-file"
                )

        # 5. Unreadable (chmod 000) tracked text and doc-image files.
        if os.geteuid() != 0:
            with self.subTest(case="chmod-000"), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp) / "repo"
                root.mkdir()
                env = self._init_git_repo(root)

                locked_py = root / "src" / "locked.py"
                locked_py.parent.mkdir(parents=True, exist_ok=True)
                locked_py.write_text(APACHE_HEADER + "\n", encoding="utf-8")
                locked_png = root / "docs" / "images" / "locked.png"
                locked_png.parent.mkdir(parents=True, exist_ok=True)
                locked_png.write_bytes(self._PNG_BYTES)
                self._git_commit_all(root, env, "add readable files before chmod")

                locked_py.chmod(0o000)
                locked_png.chmod(0o000)
                try:
                    findings = {(f.path, f.rule) for f in oss_hygiene.scan_repository(root)}
                    self.assertEqual(
                        findings,
                        {
                            ("src/locked.py", "unreadable-file"),
                            ("docs/images/locked.png", "unreadable-file"),
                        },
                    )
                    self._assert_cli_failed(
                        self._run_cli(root),
                        2,
                        "src/locked.py",
                        "docs/images/locked.png",
                        "unreadable-file",
                    )
                finally:
                    locked_py.chmod(0o644)
                    locked_png.chmod(0o644)

    def test_ac4_symlinks_refuse_binary_external_directory_and_scan_valid_text(self) -> None:
        valid_gif = self._gif(blocks=(self._GIF_LOOP_BLOCK, self._GIF_GCE_BLOCK))
        codename = "".join(("F", "a", "b", "l", "e"))
        email = "steward@" + "".join(("g", "o", "o", "g", "l", "e", ".com"))

        with tempfile.TemporaryDirectory() as tmp:
            outside = Path(tmp) / "outside.txt"
            outside.write_text("clean external file\n", encoding="utf-8")

            root = Path(tmp) / "repo"
            root.mkdir()
            env = self._init_git_repo(root)

            images = root / "docs" / "images"
            images.mkdir(parents=True, exist_ok=True)
            (images / "board.png").write_bytes(self._PNG_BYTES)
            (images / "board.gif").write_bytes(valid_gif)

            # Binary-ending symlinks (including valid targets under docs/images/ and .zip/.pdf).
            (images / "link.png").symlink_to("board.png")
            (images / "link.gif").symlink_to("board.gif")
            (images / "broken.png").symlink_to("missing.png")
            (root / "archive.zip").symlink_to("README.md")
            (root / "manual.pdf").symlink_to("README.md")

            # Outside-repo symlink, directory symlink, and text-named symlink to binary target.
            (root / "escape.md").symlink_to(outside)
            (root / "docs" / "dir-link").symlink_to("images")
            (root / "docs" / "notes.md").symlink_to("images/board.png")

            # Valid non-binary symlink to clean file inside the repo passes.
            (root / "docs" / "readme-alias.md").symlink_to("../README.md")

            # Valid non-binary symlinks to dirty/non-exempt targets report under symlink path.
            (root / "src").mkdir()
            (root / "src" / "target.txt").write_text(f"uses {codename}\n", encoding="utf-8")
            (root / "src" / "bad-alias.py").symlink_to("target.txt")
            (root / "CODE_OF_CONDUCT.md").write_text(f"Report to {email}.\n", encoding="utf-8")
            (root / "docs" / "coc-alias.md").symlink_to("../CODE_OF_CONDUCT.md")

            self._git_commit_all(root, env, "add symlinks")

            findings = {(f.path, f.rule) for f in oss_hygiene.scan_repository(root)}
            self.assertEqual(
                findings,
                {
                    ("docs/images/link.png", "binary-symlink"),
                    ("docs/images/link.gif", "binary-symlink"),
                    ("docs/images/broken.png", "binary-symlink"),
                    ("archive.zip", "binary-symlink"),
                    ("manual.pdf", "binary-symlink"),
                    ("escape.md", "symlink-outside-repo"),
                    ("docs/dir-link", "non-regular-file"),
                    ("docs/notes.md", "binary-symlink"),
                    ("src/target.txt", "internal-codename"),
                    ("src/bad-alias.py", "missing-license-header"),
                    ("src/bad-alias.py", "internal-codename"),
                    ("docs/coc-alias.md", "employee-email"),
                },
            )
            self._assert_cli_failed(
                self._run_cli(root),
                12,
                "binary-symlink",
                "symlink-outside-repo",
                "non-regular-file",
            )

    def test_ac5_plain_names_in_git_repo_give_expected_results(self) -> None:
        valid_gif = self._gif(blocks=(self._GIF_LOOP_BLOCK, self._GIF_GCE_BLOCK))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir()
            env = self._init_git_repo(root)

            images = root / "docs" / "images"
            images.mkdir(parents=True, exist_ok=True)
            (images / "board.png").write_bytes(self._PNG_BYTES)
            (images / "board.gif").write_bytes(valid_gif)
            (root / "src").mkdir()
            (root / "src" / "clean.py").write_text(
                APACHE_HEADER + "\nVALUE = 1\n", encoding="utf-8"
            )
            (root / "skills" / "demo").mkdir(parents=True)
            (root / "skills" / "demo" / "SKILL.md").write_text(
                "---\nname: demo\ndescription: Demo.\n---\nBody\n", encoding="utf-8"
            )
            self._git_commit_all(root, env, "add clean plain files")

            self.assertEqual(oss_hygiene.scan_repository(root), [])
            ok_proc = self._run_cli(root)
            self.assertEqual(ok_proc.returncode, 0, ok_proc.stderr)
            self.assertIn("oss_hygiene: OK (7 files verified)", ok_proc.stdout)

            # Plain-named violations in the same git repo must still be reported identically.
            (root / "src" / "plain.gif").write_bytes(valid_gif)
            (root / "src" / "plain.py").write_text("VALUE = 1\n", encoding="utf-8")
            self._git_commit_all(root, env, "add plain-named violations")

            findings = {(f.path, f.rule) for f in oss_hygiene.scan_repository(root)}
            self.assertEqual(
                findings,
                {
                    ("src/plain.gif", "binary-artifact"),
                    ("src/plain.py", "missing-license-header"),
                },
            )
            self._assert_cli_failed(self._run_cli(root), 2, "src/plain.gif", "src/plain.py")


if __name__ == "__main__":
    unittest.main()
