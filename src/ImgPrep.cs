using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;

namespace CuaImgPrep
{
    internal static class Program
    {
        private static ImageCodecInfo GetJpegEncoder()
        {
            return ImageCodecInfo.GetImageEncoders().FirstOrDefault(c => c.FormatID == ImageFormat.Jpeg.Guid);
        }

        private static string EncodeJpegBase64(Bitmap dst, int quality)
        {
            using (var msOut = new MemoryStream())
            {
                var enc = GetJpegEncoder();
                if (enc != null)
                {
                    using (var ep = new EncoderParameters(1))
                    {
                        ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)Math.Max(40, Math.Min(95, quality)));
                        dst.Save(msOut, enc, ep);
                    }
                }
                else
                {
                    dst.Save(msOut, ImageFormat.Jpeg);
                }
                return Convert.ToBase64String(msOut.ToArray());
            }
        }

        private static void DrawGrid(Graphics g, int dstW, int dstH)
        {
            g.CompositingMode = CompositingMode.SourceOver;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            using (var gridPen = new Pen(Color.FromArgb(65, 255, 45, 85), 1f))
            using (var labelBg = new SolidBrush(Color.FromArgb(185, 20, 20, 26)))
            using (var labelFg = new SolidBrush(Color.FromArgb(255, 255, 235, 59)))
            using (var font = new Font("Consolas", Math.Max(9f, dstW / 115f), FontStyle.Bold, GraphicsUnit.Pixel))
            {
                gridPen.DashStyle = DashStyle.Dot;
                for (int p = 100; p <= 900; p += 100)
                {
                    float x = (float)(dstW * p / 1000.0);
                    float y = (float)(dstH * p / 1000.0);
                    g.DrawLine(gridPen, x, 0, x, dstH);
                    g.DrawLine(gridPen, 0, y, dstW, y);

                    string lbl = p.ToString(CultureInfo.InvariantCulture);
                    var sz = g.MeasureString(lbl, font);
                    // Top ruler label (x)
                    g.FillRectangle(labelBg, x - sz.Width / 2f - 1, 1, sz.Width + 2, sz.Height);
                    g.DrawString(lbl, font, labelFg, x - sz.Width / 2f, 1);
                    // Left ruler label (y)
                    g.FillRectangle(labelBg, 1, y - sz.Height / 2f - 1, sz.Width + 2, sz.Height);
                    g.DrawString(lbl, font, labelFg, 1, y - sz.Height / 2f);
                }
            }
        }

        private static string ProcessLegacy(string base64Png, int maxWidth, int quality, bool drawGrid)
        {
            byte[] raw = Convert.FromBase64String(base64Png);
            using (var msIn = new MemoryStream(raw))
            using (var src = new Bitmap(msIn))
            {
                int dstW = src.Width;
                int dstH = src.Height;
                if (maxWidth > 0 && dstW > maxWidth)
                {
                    double scale = (double)maxWidth / dstW;
                    dstW = maxWidth;
                    dstH = Math.Max(1, (int)Math.Round(src.Height * scale));
                }

                using (var dst = new Bitmap(dstW, dstH, PixelFormat.Format24bppRgb))
                using (var g = Graphics.FromImage(dst))
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBilinear;
                    g.CompositingQuality = CompositingQuality.HighSpeed;
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.DrawImage(src, 0, 0, dstW, dstH);

                    if (drawGrid)
                    {
                        DrawGrid(g, dstW, dstH);
                    }

                    return "OK|" + EncodeJpegBase64(dst, quality);
                }
            }
        }

        private static string ProcessResize(string base64Png, int dstW, int dstH, int quality, bool drawGrid)
        {
            byte[] raw = Convert.FromBase64String(base64Png);
            using (var msIn = new MemoryStream(raw))
            using (var src = new Bitmap(msIn))
            {
                int srcW = src.Width;
                int srcH = src.Height;
                int outW = Math.Max(1, dstW);
                int outH = Math.Max(1, dstH);

                using (var dst = new Bitmap(outW, outH, PixelFormat.Format24bppRgb))
                using (var g = Graphics.FromImage(dst))
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = PixelOffsetMode.Half;
                    g.CompositingMode = CompositingMode.SourceCopy;
                    g.CompositingQuality = CompositingQuality.HighQuality;
                    g.DrawImage(src, new Rectangle(0, 0, outW, outH), 0, 0, srcW, srcH, GraphicsUnit.Pixel);

                    if (drawGrid)
                    {
                        DrawGrid(g, outW, outH);
                    }

                    string outB64 = EncodeJpegBase64(dst, quality);
                    return string.Format(CultureInfo.InvariantCulture, "OK|{0}|{1}|{2}|{3}|{4}", srcW, srcH, outW, outH, outB64);
                }
            }
        }

        private static void DrawHollowRing(Bitmap dst, double ringX, double ringY)
        {
            const double R = 20.0;
            int w = dst.Width;
            int h = dst.Height;
            int reach = (int)(R + 16.0);
            int minX = Math.Max(0, (int)Math.Floor(ringX) - reach);
            int maxX = Math.Min(w - 1, (int)Math.Ceiling(ringX) + reach);
            int minY = Math.Max(0, (int)Math.Floor(ringY) - reach);
            int maxY = Math.Min(h - 1, (int)Math.Ceiling(ringY) + reach);
            if (minX > maxX || minY > maxY) return;

            var rect = new Rectangle(0, 0, w, h);
            var data = dst.LockBits(rect, ImageLockMode.ReadWrite, PixelFormat.Format24bppRgb);
            try
            {
                int stride = Math.Abs(data.Stride);
                byte[] buf = new byte[stride * h];
                if (data.Stride >= 0)
                {
                    Marshal.Copy(data.Scan0, buf, 0, buf.Length);
                }
                else
                {
                    for (int y = 0; y < h; y++)
                    {
                        Marshal.Copy(new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride), buf, y * stride, stride);
                    }
                }

                for (int y = minY; y <= maxY; y++)
                {
                    int rowOff = y * stride;
                    double dy = Math.Abs((y + 0.5) - ringY);
                    for (int x = minX; x <= maxX; x++)
                    {
                        double dx = Math.Abs((x + 0.5) - ringX);
                        double dist = Math.Sqrt(dx * dx + dy * dy);
                        double offRing = Math.Abs(dist - R);
                        double offHoriz = (dx >= R && dx < R + 12.0) ? dy : double.MaxValue;
                        double offVert = (dy >= R && dy < R + 12.0) ? dx : double.MaxValue;
                        double off = Math.Min(offRing, Math.Min(offHoriz, offVert));
                        if (off <= 2.0)
                        {
                            int i = rowOff + x * 3;
                            buf[i] = 0;       // B
                            buf[i + 1] = 0;   // G
                            buf[i + 2] = 230; // R
                        }
                        else if (off <= 4.0)
                        {
                            int i = rowOff + x * 3;
                            buf[i] = 255;
                            buf[i + 1] = 255;
                            buf[i + 2] = 255;
                        }
                    }
                }

                if (data.Stride >= 0)
                {
                    Marshal.Copy(buf, 0, data.Scan0, buf.Length);
                }
                else
                {
                    for (int y = 0; y < h; y++)
                    {
                        Marshal.Copy(buf, y * stride, new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride), stride);
                    }
                }
            }
            finally
            {
                dst.UnlockBits(data);
            }
        }

        private static string ProcessCrop(
            string base64Png,
            int cropX,
            int cropY,
            int cropW,
            int cropH,
            int dstW,
            int dstH,
            int quality,
            double ringX,
            double ringY)
        {
            byte[] raw = Convert.FromBase64String(base64Png);
            using (var msIn = new MemoryStream(raw))
            using (var src = new Bitmap(msIn))
            {
                int x0 = Math.Max(0, Math.Min(src.Width - 1, cropX));
                int y0 = Math.Max(0, Math.Min(src.Height - 1, cropY));
                int x1 = Math.Max(x0 + 1, Math.Min(src.Width, cropX + cropW));
                int y1 = Math.Max(y0 + 1, Math.Min(src.Height, cropY + cropH));
                int cw = x1 - x0;
                int ch = y1 - y0;
                int outW = Math.Max(1, dstW);
                int outH = Math.Max(1, dstH);

                using (var dst = new Bitmap(outW, outH, PixelFormat.Format24bppRgb))
                {
                    using (var g = Graphics.FromImage(dst))
                    {
                        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                        g.PixelOffsetMode = PixelOffsetMode.Half;
                        g.CompositingMode = CompositingMode.SourceCopy;
                        g.CompositingQuality = CompositingQuality.HighQuality;
                        g.DrawImage(src, new Rectangle(0, 0, outW, outH), x0, y0, cw, ch, GraphicsUnit.Pixel);
                    }

                    if (ringX >= 0.0 && ringY >= 0.0)
                    {
                        DrawHollowRing(dst, ringX, ringY);
                    }

                    return "OK|" + EncodeJpegBase64(dst, quality);
                }
            }
        }

        private static byte[] CopyArgb32Bytes(Bitmap bmp, out int strideAbs)
        {
            int w = bmp.Width;
            int h = bmp.Height;
            var rect = new Rectangle(0, 0, w, h);
            var data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
            try
            {
                strideAbs = Math.Abs(data.Stride);
                byte[] buf = new byte[strideAbs * h];
                if (data.Stride >= 0)
                {
                    Marshal.Copy(data.Scan0, buf, 0, buf.Length);
                }
                else
                {
                    for (int y = 0; y < h; y++)
                    {
                        Marshal.Copy(new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride), buf, y * strideAbs, strideAbs);
                    }
                }
                return buf;
            }
            finally
            {
                bmp.UnlockBits(data);
            }
        }

        private static string ProcessDiff(string base64PngA, string base64PngB)
        {
            byte[] rawA = Convert.FromBase64String(base64PngA);
            byte[] rawB = Convert.FromBase64String(base64PngB);
            using (var msA = new MemoryStream(rawA))
            using (var msB = new MemoryStream(rawB))
            using (var bmpA = new Bitmap(msA))
            using (var bmpB = new Bitmap(msB))
            {
                if (bmpA.Width != bmpB.Width || bmpA.Height != bmpB.Height)
                {
                    return "OK|1.0|1|1";
                }

                int w = bmpA.Width;
                int h = bmpA.Height;
                int strideA;
                int strideB;
                byte[] bufA = CopyArgb32Bytes(bmpA, out strideA);
                byte[] bufB = CopyArgb32Bytes(bmpB, out strideB);

                int changedSamples = 0;
                int totalSamples = 0;
                for (int y = 0; y < h; y += 2)
                {
                    int rowA = y * strideA;
                    int rowB = y * strideB;
                    for (int x = 0; x < w; x += 2)
                    {
                        int offA = rowA + x * 4;
                        int offB = rowB + x * 4;
                        totalSamples++;
                        if (Math.Abs(bufA[offA] - bufB[offB]) > 24 ||
                            Math.Abs(bufA[offA + 1] - bufB[offB + 1]) > 24 ||
                            Math.Abs(bufA[offA + 2] - bufB[offB + 2]) > 24)
                        {
                            changedSamples++;
                        }
                    }
                }

                double ratio = totalSamples == 0 ? 0.0 : (double)changedSamples / totalSamples;
                return string.Format(CultureInfo.InvariantCulture, "OK|{0}|{1}|{2}", ratio.ToString("G", CultureInfo.InvariantCulture), changedSamples, totalSamples);
            }
        }

        private static string ProcessInfo(string base64Png)
        {
            byte[] raw = Convert.FromBase64String(base64Png);
            using (var msIn = new MemoryStream(raw))
            using (var src = new Bitmap(msIn))
            {
                return string.Format(CultureInfo.InvariantCulture, "OK|{0}|{1}", src.Width, src.Height);
            }
        }

        private static int Main(string[] args)
        {
            // Persistent stdin/stdout line server:
            // Legacy: <maxWidth>|<quality>|<grid:0|1>|<base64Png> -> OK|<base64Jpeg>
            // RESIZE: RESIZE|<dstW>|<dstH>|<quality>|<grid:0|1>|<base64Png> -> OK|<srcW>|<srcH>|<dstW>|<dstH>|<base64Jpeg>
            // CROP:   CROP|<cropX>|<cropY>|<cropW>|<cropH>|<dstW>|<dstH>|<quality>|<ringX>|<ringY>|<base64Png> -> OK|<base64Jpeg>
            // DIFF:   DIFF|<base64PngA>|<base64PngB> -> OK|<ratio>|<changedSamples>|<totalSamples>
            // INFO:   INFO|<base64Png> -> OK|<width>|<height>
            using (var reader = new StreamReader(Console.OpenStandardInput(), Encoding.ASCII))
            using (var writer = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true })
            {
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    if (line.Length == 0) continue;
                    if (line == "QUIT") break;
                    try
                    {
                        if (line.StartsWith("RESIZE|", StringComparison.Ordinal))
                        {
                            string[] parts = line.Split(new[] { '|' }, 6);
                            if (parts.Length != 6)
                            {
                                writer.WriteLine("ERR|bad_resize_frame");
                                continue;
                            }
                            int dstW = int.Parse(parts[1], CultureInfo.InvariantCulture);
                            int dstH = int.Parse(parts[2], CultureInfo.InvariantCulture);
                            int qual = int.Parse(parts[3], CultureInfo.InvariantCulture);
                            bool grid = parts[4] == "1";
                            writer.WriteLine(ProcessResize(parts[5], dstW, dstH, qual, grid));
                        }
                        else if (line.StartsWith("CROP|", StringComparison.Ordinal))
                        {
                            string[] parts = line.Split(new[] { '|' }, 11);
                            if (parts.Length != 11)
                            {
                                writer.WriteLine("ERR|bad_crop_frame");
                                continue;
                            }
                            int cropX = int.Parse(parts[1], CultureInfo.InvariantCulture);
                            int cropY = int.Parse(parts[2], CultureInfo.InvariantCulture);
                            int cropW = int.Parse(parts[3], CultureInfo.InvariantCulture);
                            int cropH = int.Parse(parts[4], CultureInfo.InvariantCulture);
                            int dstW = int.Parse(parts[5], CultureInfo.InvariantCulture);
                            int dstH = int.Parse(parts[6], CultureInfo.InvariantCulture);
                            int qual = int.Parse(parts[7], CultureInfo.InvariantCulture);
                            double ringX = double.Parse(parts[8], CultureInfo.InvariantCulture);
                            double ringY = double.Parse(parts[9], CultureInfo.InvariantCulture);
                            writer.WriteLine(ProcessCrop(parts[10], cropX, cropY, cropW, cropH, dstW, dstH, qual, ringX, ringY));
                        }
                        else if (line.StartsWith("DIFF|", StringComparison.Ordinal))
                        {
                            string[] parts = line.Split(new[] { '|' }, 3);
                            if (parts.Length != 3)
                            {
                                writer.WriteLine("ERR|bad_diff_frame");
                                continue;
                            }
                            writer.WriteLine(ProcessDiff(parts[1], parts[2]));
                        }
                        else if (line.StartsWith("INFO|", StringComparison.Ordinal))
                        {
                            string[] parts = line.Split(new[] { '|' }, 2);
                            if (parts.Length != 2)
                            {
                                writer.WriteLine("ERR|bad_info_frame");
                                continue;
                            }
                            writer.WriteLine(ProcessInfo(parts[1]));
                        }
                        else
                        {
                            string[] parts = line.Split(new[] { '|' }, 4);
                            if (parts.Length != 4)
                            {
                                writer.WriteLine("ERR|bad_frame");
                                continue;
                            }
                            int maxW = int.Parse(parts[0], CultureInfo.InvariantCulture);
                            int qual = int.Parse(parts[1], CultureInfo.InvariantCulture);
                            bool grid = parts[2] == "1";
                            writer.WriteLine(ProcessLegacy(parts[3], maxW, qual, grid));
                        }
                    }
                    catch (Exception ex)
                    {
                        writer.WriteLine("ERR|" + ex.Message.Replace('\r', ' ').Replace('\n', ' '));
                    }
                }
            }
            return 0;
        }
    }
}
