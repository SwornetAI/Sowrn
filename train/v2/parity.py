# Parity check: an untrained v0.2 network, run in PyTorch (float32) on a fixed
# token sequence. train/v2/parity.mjs runs the same params in engine/model.js
# and compares the logits.
import json, sys, torch
sys.path.insert(0, '.')
from train import Seed, CFG, rope_tables
from pathlib import Path
torch.manual_seed(42)
m = Seed(CFG).float().eval()
with torch.no_grad():
    for p in m.parameters():
        if p.dim() == 1: p.add_(torch.randn_like(p) * 0.1)   # norms off 1.0, so they are tested too
        else: p.mul_(4)                                       # bigger weights, logits far from zero
m.flat().tofile('params-parity.bin')
ids = [(i * 37 + 11) % CFG['vocab'] for i in range(40)]
cos, sin = rope_tables(CFG, 'cpu')
with torch.no_grad():
    lg = m(torch.tensor([ids]), cos, sin)[0]
Path('parity.json').write_text(json.dumps({'ids': ids, 'logits': [lg[t].tolist()[:64] for t in (0, 1, 17, 39)], 'at': [0, 1, 17, 39]}))
print('ok', sum(p.numel() for p in m.parameters()))
