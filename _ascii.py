import sys
from _png import load_png

PAL=[  # char, r,g,b
 (' ',255,255,255),  # placeholder never used (white handled below)
 ('.',150,215,245),(':',190,232,250),('~',232,246,252),(',',255,236,205),
 ('W',252,252,254),('w',236,243,250),('e',206,217,231),
 ('o',248,168,42),('O',200,120,25),('y',255,215,140),('Y',244,166,55),
 ('r',232,60,45),('R',170,35,28),
 ('k',40,48,60),('K',18,22,28),
 ('g',110,196,150),('G',60,150,100),('h',30,70,48),
 ('s',110,120,134),('S',58,66,79),
 ('b',140,210,235),('c',255,246,200),('m',120,90,60),
]
def ascii_art(path, cols=118):
    w,h,ch,px=load_png(path)
    rows=int(cols*h/w/2.05)          # char aspect correction
    cw,chh=w/cols,h/rows
    lines=[]
    for ry in range(rows):
        ln=[]
        for rx in range(cols):
            x0,x1=int(rx*cw),max(int((rx+1)*cw),int(rx*cw)+1)
            y0,y1=int(ry*chh),max(int((ry+1)*chh),int(ry*chh)+1)
            r=g=b=n=0
            for y in range(y0,y1,2):
                for x in range(x0,x1,2):
                    i=(y*w+x)*ch; r+=px[i]; g+=px[i+1]; b+=px[i+2]; n+=1
            r//=n; g//=n; b//=n
            best=None;bd=1e9
            for c,pr,pg,pb in PAL[1:]:
                d=(r-pr)**2*0.9+(g-pg)**2*1.2+(b-pb)**2*0.7
                if d<bd: bd=d;best=c
            ln.append(best)
        lines.append(''.join(ln))
    return lines

f=sys.argv[1] if len(sys.argv)>1 else '/tmp/frame_0.png'
print('\n'.join(ascii_art(f)))
