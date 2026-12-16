# Train Seed v0.2 on a GPU. The network is the same Llama-style decoder as
# engine/model.js (RMSNorm, interleaved rotary positions, SwiGLU, tied
# embeddings, no biases), so the exported float32 params drop straight into
# the browser engine. Training on a GPU is not bit-reproducible; the release
# records the data hash, this code and the final weight hash instead.
#
# Usage: python train.py --data DIR --out DIR [--steps N]
# DIR holds tokens.bin and val.bin (uint16 little-endian token ids).

import argparse, json, math, os, time, hashlib
import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from pathlib import Path

CFG = dict(vocab=4096, dim=320, layers=7, heads=5, ffn=864, ctx=512, ropeTheta=10000, eps=1e-5)


class RMSNorm(nn.Module):
    def __init__(self, d, eps):
        super().__init__()
        self.w = nn.Parameter(torch.ones(d))
        self.eps = eps

    def forward(self, x):
        x32 = x.float()
        return (x32 * torch.rsqrt(x32.pow(2).mean(-1, keepdim=True) + self.eps)).type_as(x) * self.w


def rope_tables(cfg, device):
    hd = cfg['dim'] // cfg['heads']
    half = hd // 2
    i = torch.arange(half, dtype=torch.float64)
    freq = torch.exp(-(2 * i / hd) * math.log(cfg['ropeTheta']))
    pos = torch.arange(cfg['ctx'], dtype=torch.float64)
    ang = pos[:, None] * freq[None, :]
    return torch.cos(ang).float().to(device), torch.sin(ang).float().to(device)


def apply_rope(x, cos, sin):
    # x: (B, H, T, hd); pairs (2i, 2i+1) rotate together, as in engine/model.js.
    T = x.shape[2]
    x2 = x.float().reshape(*x.shape[:-1], -1, 2)
    a, b = x2[..., 0], x2[..., 1]
    c, s = cos[:T][None, None], sin[:T][None, None]
    out = torch.stack((a * c - b * s, a * s + b * c), dim=-1)
    return out.reshape(x.shape).type_as(x)


class Block(nn.Module):
    def __init__(self, cfg):
        super().__init__()
        D, Fd = cfg['dim'], cfg['ffn']
        self.rms1 = RMSNorm(D, cfg['eps'])
        self.wq = nn.Linear(D, D, bias=False)
        self.wk = nn.Linear(D, D, bias=False)
        self.wv = nn.Linear(D, D, bias=False)
        self.wo = nn.Linear(D, D, bias=False)
        self.rms2 = RMSNorm(D, cfg['eps'])
        self.w1 = nn.Linear(D, Fd, bias=False)
        self.w3 = nn.Linear(D, Fd, bias=False)
        self.w2 = nn.Linear(Fd, D, bias=False)
        self.H = cfg['heads']

    def forward(self, x, cos, sin):
        B, T, D = x.shape
        hd = D // self.H
        h = self.rms1(x)
        q = self.wq(h).view(B, T, self.H, hd).transpose(1, 2)
        k = self.wk(h).view(B, T, self.H, hd).transpose(1, 2)
        v = self.wv(h).view(B, T, self.H, hd).transpose(1, 2)
        q, k = apply_rope(q, cos, sin), apply_rope(k, cos, sin)
        a = F.scaled_dot_product_attention(q, k, v, is_causal=True)
        x = x + self.wo(a.transpose(1, 2).reshape(B, T, D))
        h = self.rms2(x)
        return x + self.w2(F.silu(self.w1(h)) * self.w3(h))


class Seed(nn.Module):
    def __init__(self, cfg):
        super().__init__()
        self.cfg = cfg
        self.emb = nn.Embedding(cfg['vocab'], cfg['dim'])
        self.blocks = nn.ModuleList(Block(cfg) for _ in range(cfg['layers']))
        self.rmsf = RMSNorm(cfg['dim'], cfg['eps'])
        std, out_std = 0.02, 0.02 / math.sqrt(2 * cfg['layers'])
        for n, p in self.named_parameters():
            if p.dim() == 2:
                nn.init.normal_(p, 0, out_std if n.endswith(('wo.weight', 'w2.weight')) else std)

    def forward(self, idx, cos, sin):
        x = self.emb(idx)
        for b in self.blocks:
            x = b(x, cos, sin)
        return self.rmsf(x) @ self.emb.weight.t()

    def flat(self):
        """All params as float32 in engine/model.js layout order."""
        parts = [self.emb.weight]
        for b in self.blocks:
            parts += [b.rms1.w, b.wq.weight, b.wk.weight, b.wv.weight, b.wo.weight, b.rms2.w, b.w1.weight, b.w3.weight, b.w2.weight]
        parts.append(self.rmsf.w)
        return torch.cat([p.detach().float().reshape(-1).cpu() for p in parts]).numpy().astype('<f4')

    def params_in_order(self):
        ps = [self.emb.weight]
        for b in self.blocks:
            ps += [b.rms1.w, b.wq.weight, b.wk.weight, b.wv.weight, b.wo.weight, b.rms2.w, b.w1.weight, b.w3.weight, b.w2.weight]
        return ps + [self.rmsf.w]

    @torch.no_grad()
    def load_flat(self, flat):
        """Inverse of flat(): load a params-*.bin written by this script or pack.js's input."""
        off = 0
        for p in self.params_in_order():
            n = p.numel()
            p.copy_(torch.from_numpy(flat[off:off + n].copy()).view_as(p))
            off += n
        assert off == flat.size, f'params file has {flat.size} floats, model needs {off}'


def batches(tokens, B, T, gen):
    n = len(tokens) - T - 1
    while True:
        ix = torch.randint(0, n, (B,), generator=gen).numpy()
        x = np.stack([tokens[i:i + T + 1] for i in ix]).astype(np.int64)
        yield torch.from_numpy(x[:, :-1]), torch.from_numpy(x[:, 1:])


@torch.no_grad()
def evaluate(model, val, cos, sin, dev, T, n=40):
    model.eval()
    g = torch.Generator().manual_seed(7)
    it = batches(val, 32, T, g)
    tot = 0.0
    for _ in range(n):
        x, y = next(it)
        with torch.autocast('cuda', dtype=torch.bfloat16):
            lg = model(x.to(dev), cos, sin)
        tot += F.cross_entropy(lg.float().view(-1, lg.size(-1)), y.to(dev).view(-1)).item()
    model.train()
    return tot / n


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--data', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--steps', type=int, default=0, help='0 = about 1.5 passes over the data')
    ap.add_argument('--batch', type=int, default=128)
    ap.add_argument('--lr', type=float, default=2e-3)
    ap.add_argument('--export-init', action='store_true', help='write untrained params and exit (parity test)')
    ap.add_argument('--init', help='start from this params-*.bin (fine-tuning) instead of random weights')
    ap.add_argument('--val', default='val.bin', help='validation files in --data, comma separated; each is logged as val_<name>')
    ap.add_argument('--cfg', help='JSON overrides for CFG, e.g. {"vocab":16384,"dim":768}')
    ap.add_argument('--accum', type=int, default=1, help='micro-batches per optimizer step')
    ap.add_argument('--compile', action='store_true', help='torch.compile the model (CUDA)')
    ap.add_argument('--save-every', type=int, default=5000)
    a = ap.parse_args()
    if a.cfg:
        CFG.update(json.loads(a.cfg))
    os.makedirs(a.out, exist_ok=True)
    torch.manual_seed(42)
    dev = 'cuda' if torch.cuda.is_available() else 'cpu'
    model = Seed(CFG).to(dev)
    nparams = sum(p.numel() for p in model.parameters())
    if a.export_init:
        model.flat().tofile(os.path.join(a.out, 'params-init.bin'))
        print('params', nparams)
        return

    if a.init:
        model.load_flat(np.fromfile(a.init, dtype='<f4'))
        print('init from', a.init, flush=True)

    tokens = np.memmap(os.path.join(a.data, 'tokens.bin'), dtype='<u2', mode='r')
    vals = {n.split('.')[0]: np.memmap(os.path.join(a.data, n), dtype='<u2', mode='r') for n in a.val.split(',')}
    T, B = CFG['ctx'], a.batch
    steps = a.steps or int(1.5 * len(tokens) / (B * T * a.accum))
    warm = min(1000, steps // 20)
    print(f'params {nparams:,} tokens {len(tokens):,} steps {steps} ({steps * B * T * a.accum / 1e6:.0f} M tokens)', flush=True)
    fwd = torch.compile(model) if a.compile and dev == 'cuda' else model

    torch.backends.cuda.matmul.allow_tf32 = True
    decay = [p for p in model.parameters() if p.dim() == 2]
    other = [p for p in model.parameters() if p.dim() < 2]
    opt = torch.optim.AdamW([{'params': decay, 'weight_decay': 0.1}, {'params': other, 'weight_decay': 0.0}],
                            lr=a.lr, betas=(0.9, 0.95), eps=1e-8, fused=(dev == 'cuda'))
    cos, sin = rope_tables(CFG, dev)
    it = batches(tokens, B, T, torch.Generator().manual_seed(42))
    t0 = time.time()
    for step in range(1, steps + 1):
        lr = a.lr * (step / warm if step <= warm else 0.1 + 0.9 * 0.5 * (1 + math.cos(math.pi * (step - warm) / (steps - warm))))
        for g in opt.param_groups:
            g['lr'] = lr
        opt.zero_grad(set_to_none=True)
        for _ in range(a.accum):
            x, y = next(it)
            x, y = x.to(dev, non_blocking=True), y.to(dev, non_blocking=True)
            with torch.autocast('cuda', dtype=torch.bfloat16):
                lg = fwd(x, cos, sin)
            loss = F.cross_entropy(lg.float().view(-1, lg.size(-1)), y.view(-1))
            (loss / a.accum).backward()
        torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        opt.step()
        if step % 100 == 0 or step == steps:
            rec = {'step': step, 'loss': round(loss.item(), 4), 'lr': lr, 'sec': round(time.time() - t0)}
            if step % 1000 == 0 or step == steps:
                for name, v in vals.items():
                    rec['val' if name == 'val' else f'val_{name}'] = round(evaluate(model, v, cos, sin, dev, T), 4)
            with open(os.path.join(a.out, 'train-log.jsonl'), 'a') as log:
                log.write(json.dumps(rec) + '\n')
            print(rec, flush=True)
        if step % a.save_every == 0 or step == steps:
            flat = model.flat()
            flat.tofile(os.path.join(a.out, f'params-{step}.bin'))
            Path(os.path.join(a.out, 'latest.json')).write_text(json.dumps({'step': step, 'cfg': CFG, 'params': int(flat.size),
                       'paramsSha256': hashlib.sha256(flat.tobytes()).hexdigest()}))


if __name__ == '__main__':
    main()
