# TUM RGB-D dizisini RoomScan biçimine çevirir: 320×240 derinlik (m, float32), 160×120 RGB, pozlar (JSON).
# Kullanım: python3 tools/tum_convert.py <veri klasörü> <çıktı öneki> [adım] [anahtar kare adımı]
# Anahtar kare adımı verilirse o karelerin 640×480 RGB görüntüsü <önek>.krgb dosyasına yazılır (splat testi).
import sys, os, json, numpy as np
from PIL import Image
D = sys.argv[1]; OUT = sys.argv[2]; STEP = int(sys.argv[3]) if len(sys.argv)>3 else 2
KEY = int(sys.argv[4]) if len(sys.argv)>4 else 0
keys=[]; krgb=[]; kposes=[]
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
# fr1 RGB merceği belirgin radyal bozulmalı (TUM kalibrasyonu); derinlik RGB'ye kayıtlı → ikisi de düzeltilir.
FX,FY,CX,CY=517.3,516.5,318.6,255.3; K1,K2,P1,P2,K3=0.2624,-0.9531,-0.0054,0.0026,1.1633
uu,vv=np.meshgrid(np.arange(640)+0.0,np.arange(480)+0.0)
xn=(uu-CX)/FX; yn=(vv-CY)/FY; r2=xn*xn+yn*yn; rad=1+K1*r2+K2*r2*r2+K3*r2**3
xd=xn*rad+2*P1*xn*yn+P2*(r2+2*xn*xn); yd=yn*rad+P1*(r2+2*yn*yn)+2*P2*xn*yn
MU=xd*FX+CX; MV=yd*FY+CY
def und_nearest(a):
    iu=np.clip(np.round(MU).astype(int),0,639); iv=np.clip(np.round(MV).astype(int),0,479)
    o=a[iv,iu].copy(); o[(MU<0)|(MU>639)|(MV<0)|(MV>479)]=0; return o
def und_bilinear(a):
    u0=np.clip(np.floor(MU).astype(int),0,638); v0=np.clip(np.floor(MV).astype(int),0,478)
    fu=np.clip(MU-u0,0,1)[...,None]; fv=np.clip(MV-v0,0,1)[...,None]; a=a.astype(np.float32)
    o=(a[v0,u0]*(1-fu)*(1-fv)+a[v0,u0+1]*fu*(1-fv)+a[v0+1,u0]*(1-fu)*fv+a[v0+1,u0+1]*fu*fv)
    return np.clip(o+0.5,0,255).astype(np.uint8)
UND = os.environ.get('UNDISTORT','1')=='1'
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
    full=np.array(Image.open(os.path.join(D,rgb[k][1])).convert('RGB'),dtype=np.uint8)
    if UND: d=und_nearest(d); full=und_bilinear(full)
    d=d[::2,::2].copy()  # 320x240 (bilinear olmadan: kenar karışması yok)
    c=np.array(Image.fromarray(full).resize((160,120),Image.BILINEAR),dtype=np.uint8)
    if KEY and len(frames)%KEY==0:
        jr=np.argmin(abs(gt[:,0]-rgbt[k]))  # anahtar karenin pozu: RGB zaman damgasında
        kposes.append({'R':quat(gt[jr,4:8]).tolist(),'t3':gt[jr,1:4].tolist(),'dt':float(rgbt[k]-t)})
        keys.append(len(frames)); krgb.append(full)
    depths.append(d.astype(np.float32)); cols.append(c)
    frames.append({'t':t,'R':R.tolist(),'t3':tr.tolist()})
gw=np.array(gw); m=gw.mean(0)
print('frames',len(frames),'gravity mean',m, 'norm',np.linalg.norm(m),'std',gw.std(0))
np.concatenate([x.ravel() for x in depths]).tofile(OUT+'.depth')
np.concatenate([x.ravel() for x in cols]).tofile(OUT+'.rgb')
if keys: np.concatenate([x.ravel() for x in krgb]).tofile(OUT+'.krgb')
json.dump({'keys':keys,'kposes':kposes,'KW':640,'KH':480,'frames':frames,'W':320,'H':240,'CW':160,'CH':120,'fx':517.3/2,'fy':516.5/2,'cx':318.6/2,'cy':255.3/2,'gravity':m.tolist()},open(OUT+'.json','w'))
