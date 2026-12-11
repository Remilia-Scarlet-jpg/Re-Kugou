# Build Windows .ico from the pink wing artwork.
# ASCII only (PowerShell 5.1 parses non-BOM UTF-8 as GBK).
#   input : icon-out/wing-icon-pink.png (1536x1536)
#   output: build/icon.ico (256/128/64/48/32/16) + build/icon.png
#           plus icon-{1024,512,256,...,16}.png and sheet.png in icon-out/
#
#   powershell -File scripts/gen_icon_wing.ps1 [-Out <folder>]
#
# Rendering: sizes >= 64 use a straight area-average downscale of the artwork;
# 48/32/16 use class coverage (plate / rose fill / maroon contour / black triangle)
# with a gamma boost so the 1-2 px outline still reads.
param([string]$Out = '')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$code = @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Collections.Generic;

public class Ico {
    public int W, H, Stride;
    public byte[] Buf;

    public int CX = 768, CY = 706, SIDE = 1258;
    public double Radius = 0.215;

    public void Load(string path) {
        using (var b = new Bitmap(path)) {
            W = b.Width; H = b.Height;
            var d = b.LockBits(new Rectangle(0, 0, W, H), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
            Stride = d.Stride;
            Buf = new byte[Stride * H];
            Marshal.Copy(d.Scan0, Buf, 0, Buf.Length);
            b.UnlockBits(d);
        }
    }

    int P(int x, int y, int c) {
        if (x < 0) x = 0; if (x >= W) x = W - 1;
        if (y < 0) y = 0; if (y >= H) y = H - 1;
        return Buf[y * Stride + x * 3 + c];
    }

    static double SdRound(double px, double py, double r) {
        double qx = Math.Abs(px - 0.5) - (0.5 - r);
        double qy = Math.Abs(py - 0.5) - (0.5 - r);
        double ax = Math.Max(qx, 0), ay = Math.Max(qy, 0);
        return Math.Sqrt(ax * ax + ay * ay) + Math.Min(Math.Max(qx, qy), 0) - r;
    }

    // 0 = plate, 1 = wing fill, 2 = maroon outline, 3 = black triangle outline
    int IsLine(int x, int y) {
        int r = P(x, y, 2), g = P(x, y, 1), b = P(x, y, 0);
        if (r < 60 && g < 60 && b < 70) return 3;
        if (r > 55 && g < 90 && r - g > 45) {
            // darker reds are the contour, the pale rose is the wing body
            if (r < 180) return 2;
            return 1;
        }
        if (r > 195 && r - g > 22 && r - b > 15) return 1;
        return 0;
    }

    public byte[] Render(int size, bool art, double lineGamma) {
        int n2 = size * size;
        byte[] dst = new byte[n2 * 4];
        double scale = (double)SIDE / size;
        int bgR = P(40, 40, 2), bgG = P(40, 40, 1), bgB = P(40, 40, 0);   // plate colour, far from the art

        double[] cov = new double[n2];
        double[] accR = new double[n2], accG = new double[n2], accB = new double[n2];
        double[] cMar = new double[n2], cBlk = new double[n2], cFil = new double[n2];
        int SS = (size <= 32) ? 6 : 4;
        double inv = 1.0 / (SS * SS);

        for (int dy = 0; dy < size; dy++) {
            for (int dx = 0; dx < size; dx++) {
                int idx = dy * size + dx;
                double sr = 0, sg = 0, sb = 0, mar = 0, fil = 0, blk = 0, cvg = 0;
                for (int sy = 0; sy < SS; sy++) {
                    for (int sx = 0; sx < SS; sx++) {
                        double fx = CX - SIDE * 0.5 + (dx + (sx + 0.5) / SS) * scale;
                        double fy = CY - SIDE * 0.5 + (dy + (sy + 0.5) / SS) * scale;
                        int ix = (int)fx, iy = (int)fy;
                        sr += P(ix, iy, 2); sg += P(ix, iy, 1); sb += P(ix, iy, 0);
                        if (!art) {
                            int c = IsLine(ix, iy);
                            if (c == 2) mar += 1;
                            else if (c == 3) blk += 1;
                            else if (c == 1) fil += 1;
                        }
                        double nx = (dx + (sx + 0.5) / SS) / size;
                        double ny = (dy + (sy + 0.5) / SS) / size;
                        if (SdRound(nx, ny, Radius) < 0) cvg += 1;
                    }
                }
                if (art) { accR[idx] = sr * inv; accG[idx] = sg * inv; accB[idx] = sb * inv; }
                cMar[idx] = mar * inv; cBlk[idx] = blk * inv; cFil[idx] = fil * inv;
                cov[idx] = cvg * inv;
            }
        }

        const double inkR = 128, inkG = 14, inkB = 32;
        const double blkR = 12, blkG = 12, blkB = 14;
        const double filR = 247, filG = 198, filB = 213;

        for (int i = 0; i < n2; i++) {
            double r, g, b;
            if (art) {
                r = accR[i]; g = accG[i]; b = accB[i];
            } else {
                r = bgR; g = bgG; b = bgB;
                double fa = Math.Pow(Math.Min(1.0, cFil[i] * 1.2), lineGamma);
                r = r + (filR - r) * fa;
                g = g + (filG - g) * fa;
                b = b + (filB - b) * fa;
                double ma = Math.Pow(Math.Min(1.0, cMar[i] * 1.6), lineGamma);
                r = r + (inkR - r) * ma;
                g = g + (inkG - g) * ma;
                b = b + (inkB - b) * ma;
                double ba = Math.Pow(Math.Min(1.0, cBlk[i] * 1.8), lineGamma);
                r = r + (blkR - r) * ba;
                g = g + (blkG - g) * ba;
                b = b + (blkB - b) * ba;
            }
            if (r < 0) r = 0; if (r > 255) r = 255;
            if (g < 0) g = 0; if (g > 255) g = 255;
            if (b < 0) b = 0; if (b > 255) b = 255;
            int o = i * 4;
            dst[o] = (byte)Math.Round(b);
            dst[o + 1] = (byte)Math.Round(g);
            dst[o + 2] = (byte)Math.Round(r);
            dst[o + 3] = (byte)Math.Round(cov[i] * 255);
        }
        return dst;
    }

    public static Bitmap ToBitmap(byte[] rgba, int size) {
        var bmp = new Bitmap(size, size, PixelFormat.Format32bppArgb);
        var d = bmp.LockBits(new Rectangle(0, 0, size, size), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
        Marshal.Copy(rgba, 0, d.Scan0, rgba.Length);
        bmp.UnlockBits(d);
        return bmp;
    }

    public static byte[] ToPng(byte[] rgba, int size) {
        using (var bmp = ToBitmap(rgba, size))
        using (var ms = new MemoryStream()) {
            bmp.Save(ms, ImageFormat.Png);
            return ms.ToArray();
        }
    }

    public static byte[] ToDib(byte[] rgba, int size) {
        int maskRow = ((size + 31) / 32) * 4;
        int xorLen = size * size * 4;
        int maskLen = maskRow * size;
        var ms = new MemoryStream(40 + xorLen + maskLen);
        var w = new BinaryWriter(ms);
        w.Write(40); w.Write(size); w.Write(size * 2);
        w.Write((short)1); w.Write((short)32); w.Write(0);
        w.Write(xorLen + maskLen);
        w.Write(0); w.Write(0); w.Write(0); w.Write(0);
        for (int y = size - 1; y >= 0; y--) w.Write(rgba, y * size * 4, size * 4);
        w.Write(new byte[maskLen]);
        w.Flush();
        return ms.ToArray();
    }

    public static byte[] PackIco(List<int> sizes, List<byte[]> blobs) {
        int n = sizes.Count;
        var ms = new MemoryStream();
        var w = new BinaryWriter(ms);
        w.Write((short)0); w.Write((short)1); w.Write((short)n);
        int offset = 6 + 16 * n;
        for (int i = 0; i < n; i++) {
            int s = sizes[i];
            w.Write((byte)(s >= 256 ? 0 : s));
            w.Write((byte)(s >= 256 ? 0 : s));
            w.Write((byte)0); w.Write((byte)0);
            w.Write((short)1); w.Write((short)32);
            w.Write(blobs[i].Length);
            w.Write(offset);
            offset += blobs[i].Length;
        }
        for (int i = 0; i < n; i++) w.Write(blobs[i]);
        w.Flush();
        return ms.ToArray();
    }
}
'@
if (-not ("Ico" -as [type])) { Add-Type -TypeDefinition $code -ReferencedAssemblies System.Drawing }

$root = Split-Path $PSScriptRoot -Parent        # project root
$srcDir = Join-Path $root 'icon-out'
$outDir = if ($Out) { $Out } else { Join-Path $root 'build' }
$ico  = New-Object Ico
$ico.Load((Join-Path $srcDir 'wing-icon-pink.png'))

# size -> art?, line gamma (only used by the line path)
$plan = @(
    @{ s = 256; art = $true;  g = 1.0 },
    @{ s = 128; art = $true;  g = 1.0 },
    @{ s = 64;  art = $true;  g = 1.0 },
    @{ s = 48;  art = $false; g = 0.80 },
    @{ s = 32;  art = $false; g = 0.70 },
    @{ s = 16;  art = $false; g = 0.60 }
)

$sizes = New-Object 'System.Collections.Generic.List[int]'
$blobs = New-Object 'System.Collections.Generic.List[byte[]]'
$cache = @{}

foreach ($p in $plan) {
    $rgba = $ico.Render($p.s, $p.art, $p.g)
    $cache[$p.s] = $rgba
    if ($p.s -ge 128) { $blobs.Add([Ico]::ToPng($rgba, $p.s)) }
    else { $blobs.Add([Ico]::ToDib($rgba, $p.s)) }
    $sizes.Add($p.s)
    [System.IO.File]::WriteAllBytes((Join-Path $srcDir ("icon-{0}.png" -f $p.s)), [Ico]::ToPng($rgba, $p.s))
}
[System.IO.File]::WriteAllBytes((Join-Path $outDir 'icon.ico'), [Ico]::PackIco($sizes, $blobs))

foreach ($s in 1024, 512, 256) {
    $rgba = $ico.Render($s, $true, 1.0)
    [System.IO.File]::WriteAllBytes((Join-Path $srcDir ("icon-{0}.png" -f $s)), [Ico]::ToPng($rgba, $s))
}

# electron-builder also wants a PNG next to the .ico
Copy-Item -LiteralPath (Join-Path $srcDir 'icon-256.png') -Destination (Join-Path $outDir 'icon.png') -Force

# inspection sheet: 16/24/32/48/64/128/256 upscaled with nearest neighbour
$tiles = @(16, 24, 32, 48, 64, 128, 256)
$cell = 220; $gap = 14
$sheet = New-Object System.Drawing.Bitmap (($cell + $gap) * $tiles.Count + $gap), ($cell + 2 * $gap), ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$gfx = [System.Drawing.Graphics]::FromImage($sheet)
$gfx.Clear([System.Drawing.Color]::FromArgb(255, 247, 242, 235))
$gfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
$gfx.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
$x = $gap
foreach ($s in $tiles) {
    $rgba = $null
    if ($cache.ContainsKey($s)) { $rgba = $cache[$s] }
    else { $rgba = $ico.Render($s, $false, 0.70); $cache[$s] = $rgba }
    $bmp = [Ico]::ToBitmap($rgba, $s)
    $gfx.DrawImage($bmp, (New-Object System.Drawing.Rectangle $x, $gap, $cell, $cell))
    $bmp.Dispose()
    $x += $cell + $gap
}
$gfx.Dispose()
$sheet.Save((Join-Path $srcDir 'sheet.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$sheet.Dispose()

Write-Output ("icon.ico {0} bytes / entries {1}" -f (Get-Item (Join-Path $outDir 'icon.ico')).Length, ($sizes -join ','))
