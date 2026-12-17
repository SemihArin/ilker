# TUM RGB-D dizisini RoomScan biçimine çevirir: 320×240 derinlik (m, float32), 160×120 RGB, pozlar (JSON).
# Kullanım: python3 tools/tum_convert.py <veri klasörü> <çıktı öneki> [adım]
import sys, os, json, numpy as np
from PIL import Image
D = sys.argv[1]; OUT = sys.argv[2]; STEP = int(sys.argv[3]) if len(sys.argv)>3 else 2
def readlist(f):
    r=[]
    for l in open(os.path.join(D,f)):
        if l.startswith('#'): continue
        p=l.split()
        if p: r.append(p)
    return r
gt = np.array([[float(x) for x in p] for p in readlist('groundtruth.txt')])
dep = readlist('depth.txt'); rgb = readlist('rgb.txt')
acc = np.array([[float(x) for x in p] for p in readlist('accelerometer.txt')])
rgbt = np.array([float(p[0]) for p in rgb])
def quat(q):
    x,y,z,w=q
    return np.array([[1-2*(y*y+z*z),2*(x*y-z*w),2*(x*z+y*w)],[2*(x*y+z*w),1-2*(x*x+z*z),2*(y*z-x*w)],[2*(x*z-y*w),2*(y*z+x*w),1-2*(x*x+y*y)]])
frames=[]; depths=[]; cols=[]; gw=[]
for i in range(0,len(dep),STEP):
    t=float(dep[i][0]); j=np.argmin(abs(gt[:,0]-t))
    if abs(gt[j,0]-t)>0.02: continue
    k=np.argmin(abs(rgbt-t))
    if abs(rgbt[k]-t)>0.03: continue
    R=quat(gt[j,4:8]); tr=gt[j,1:4]
    a=acc[np.argmin(abs(acc[:,0]-t)),1:4]
    gw.append(R@a)
    d=np.array(Image.open(os.path.join(D,dep[i][1])),dtype=np.float32)/5000.0
    d=d[::2,::2].copy()  # 320x240 (bilinear olmadan: kenar karışması yok)
    c=np.array(Image.open(os.path.join(D,rgb[k][1])).convert('RGB').resize((160,120),Image.BILINEAR),dtype=np.uint8)
    depths.append(d.astype(np.float32)); cols.append(c)
    frames.append({'t':t,'R':R.tolist(),'t3':tr.tolist()})
gw=np.array(gw); m=gw.mean(0)
print('frames',len(frames),'gravity mean',m, 'norm',np.linalg.norm(m),'std',gw.std(0))
np.concatenate([x.ravel() for x in depths]).tofile(OUT+'.depth')
np.concatenate([x.ravel() for x in cols]).tofile(OUT+'.rgb')
json.dump({'frames':frames,'W':320,'H':240,'CW':160,'CH':120,'fx':517.3/2,'fy':516.5/2,'cx':318.6/2,'cy':255.3/2,'gravity':m.tolist()},open(OUT+'.json','w'))
