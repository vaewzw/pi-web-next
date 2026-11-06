import sys, colorsys
from _png import load_png

def classify(r,g,b):
    h,l,s = colorsys.rgb_to_hls(r/255,g/255,b/255)
    if l<0.30: return '#'
    if s<0.16:
        if l>0.86: return 'W'
        if l>0.68: return '='
        return '+'
    hd=h*360
    if 175<=hd<=265: return ' '            # sky/blue
    if 95<=hd<175:  return ',' if l<0.72 else ';'   # green
    if hd<45 or hd>=330:                            # red / orange
        return 'R' if (l<0.55 and s>0.45) else ('o' if s>0.5 else 'y')
    if 45<=hd<70: return 'y'               # yellow
    return '?'

def art(path, box, cols=118):
    w,h,ch,px=load_png(path)
    S=2.0                                  # px per svg unit
    x0,y0,x1,y1=[v*S for v in box]
    cw=(x1-x0)/cols; rows=int((y1-y0)/cw/2.05)
    R=[]
    for ry in range(rows):
        line=[]
        for rx in range(cols):
            ax0,ax1=int(x0+rx*cw),max(int(x0+(rx+1)*cw),int(x0+rx*cw)+1)
            ay0,ay1=int(y0+ry*cw*2.05),max(int(y0+(ry+1)*cw*2.05),int(y0+ry*cw*2.05)+1)
            r=g=b=n=0
            for yy in range(ay0,min(ay1,h),2):
                for xx in range(ax0,min(ax1,w),2):
                    i=(yy*w+xx)*ch; r+=px[i];g+=px[i+1];b+=px[i+2];n+=1
            if n==0: line.append(' '); continue
            line.append(classify(r//n,g//n,b//n))
        R.append(''.join(line))
    return R

box=[float(v) for v in sys.argv[2:6]]
print('\n'.join(art(sys.argv[1], box, int(sys.argv[6]) if len(sys.argv)>6 else 118)))
