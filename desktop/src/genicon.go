//go:build ignore

// 生成 icon.ico：按 page/icon.svg 的设计程序化重绘（深底圆角 + 珊瑚色时钟），
// 4 倍超采样抗锯齿，输出 256/48/32/16 四档 PNG 条目的 ICO。
// 用法：go run genicon.go（在 desktop/src/ 下执行，产出 icon.ico）。
package main

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/png"
	"math"
	"os"
)

const (
	bgHex    = 0x0f172a // 深底（与 icon.svg 的 rect fill 一致）
	lineHex  = 0xf97066 // 珊瑚色描边
	strokeW  = 4.0      // 64 空间里的描边宽
	SS       = 4        // 超采样倍数
	cornerR  = 14.0     // 圆角半径
)

var sizes = []int{256, 48, 32, 16}

func mix(a, b float64, t float64) float64 { return a + (b-a)*t }

func hexRGB(h int) (uint8, uint8, uint8) {
	return uint8(h >> 16 & 0xff), uint8(h >> 8 & 0xff), uint8(h & 0xff)
}

// 在 64 空间里判定一个点落在哪一层：描边 > 底 > 透明。
func shade(x, y float64) int {
	// 圆角矩形内部判定（0..64）
	rx, ry := cornerR, cornerR
	inRect := false
	if x >= 0 && x <= 64 && y >= 0 && y <= 64 {
		cx := math.Max(rx-x, 0) + math.Max(x-(64-rx), 0)
		cy := math.Max(ry-y, 0) + math.Max(y-(64-ry), 0)
		inRect = cx*cx+cy*cy <= rx*rx // 角外区域按圆角判定；直边区域 cx/cy 为 0 恒成立
	}
	// 描边形状：时钟圆盘 + 两根指针 + 顶部横线
	const cxc, cyc, cr = 32.0, 34.0, 18.0
	half := strokeW / 2
	inStroke :=
		math.Abs(math.Hypot(x-cxc, y-cyc)-cr) <= half || // 圆
		segDist(x, y, 32, 24, 32, 34) <= half || // 竖针
		segDist(x, y, 32, 34, 40, 40) <= half || // 斜针
		segDist(x, y, 24, 10, 40, 10) <= half // 顶部横线
	if inStroke {
		return 2
	}
	if inRect {
		return 1
	}
	return 0
}

func segDist(px, py, x1, y1, x2, y2 float64) float64 {
	dx, dy := x2-x1, y2-y1
	l2 := dx*dx + dy*dy
	if l2 == 0 {
		return math.Hypot(px-x1, py-y1)
	}
	t := ((px-x1)*dx + (py-y1)*dy) / l2
	if t < 0 {
		t = 0
	} else if t > 1 {
		t = 1
	}
	return math.Hypot(px-(x1+t*dx), py-(y1+t*dy))
}

func render(size int) []byte {
	n := size * SS
	img := image.NewNRGBA(image.Rect(0, 0, size, size))
	acc := make([]float64, n*n*4)
	for y := 0; y < n; y++ {
		for x := 0; x < n; x++ {
			s := shade((float64(x)+0.5)*64/float64(n), (float64(y)+0.5)*64/float64(n))
			r, g, b := hexRGB(lineHex)
			a := 255.0
			if s == 1 {
				r, g, b = hexRGB(bgHex)
			} else if s == 0 {
				a = 0
			}
			base := (y*n + x) * 4
			acc[base], acc[base+1], acc[base+2], acc[base+3] = float64(r), float64(g), float64(b), a
		}
	}
	// 盒式降采样：SS×SS 取平均
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			var sum [4]float64
			for dy := 0; dy < SS; dy++ {
				for dx := 0; dx < SS; dx++ {
					base := ((y*SS+dy)*n + (x*SS + dx)) * 4
					for c := 0; c < 4; c++ {
						sum[c] += acc[base+c]
					}
				}
			}
			inv := 1.0 / float64(SS*SS)
			i := img.PixOffset(x, y)
			img.Pix[i+0] = uint8(mix(0, sum[0]*inv, 1) + 0.5)
			img.Pix[i+1] = uint8(sum[1]*inv + 0.5)
			img.Pix[i+2] = uint8(sum[2]*inv + 0.5)
			img.Pix[i+3] = uint8(sum[3]*inv + 0.5)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		panic(err)
	}
	return buf.Bytes()
}

func main() {
	var pngs [][]byte
	for _, s := range sizes {
		pngs = append(pngs, render(s))
	}
	var out bytes.Buffer
	// ICONDIR
	out.Write([]byte{0, 0, 1, 0})
	binary.Write(&out, binary.LittleEndian, uint16(len(sizes)))
	offset := 6 + 16*len(sizes)
	for i, s := range sizes {
		dim := uint8(s)
		if s == 256 {
			dim = 0
		}
		out.Write([]byte{dim, dim, 0, 0}) // 宽、高（256 记 0）、色板数、保留
		binary.Write(&out, binary.LittleEndian, uint16(1))  // 色平面
		binary.Write(&out, binary.LittleEndian, uint16(32)) // 位深
		binary.Write(&out, binary.LittleEndian, uint32(len(pngs[i])))
		binary.Write(&out, binary.LittleEndian, uint32(offset))
		offset += len(pngs[i])
	}
	for _, p := range pngs {
		out.Write(p)
	}
	if err := os.WriteFile("icon.ico", out.Bytes(), 0o644); err != nil {
		panic(err)
	}
	println("icon.ico written,", len(out.Bytes()), "bytes")
}
