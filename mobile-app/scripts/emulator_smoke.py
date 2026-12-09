"""Exercise the installed Android WebView against the real, isolated gateway.
Requires aiohttp + websocket-client in the local test Python, not in the APK.
"""
from __future__ import annotations
import argparse
import asyncio
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import urllib.request
import xml.etree.ElementTree as ET
import websocket

ROOT = Path(__file__).resolve().parents[2]
# Real gateway and existing H5 fixture; no rewritten gateway login page.
sys.path.insert(0, str(ROOT / 'bridge' / 'src'))
sys.path.insert(0, str(ROOT / 'bridge' / 'tests'))
from cc_haha_gateway.app import GatewayApp
from cc_haha_tunnel.client import TunnelClient
from fixtures.fake_h5 import FakeH5Server

PASSWORD = 'Isolated Android test password 9!'
PACKAGE = 'com.cchaha.mobile.testgateway'

class Android:
    def __init__(self, adb: str, output: Path):
        self.adb = adb
        self.output = output
        self.ws = None
        self.seq = 0
        self.results = []
    def cmd(self, *args, check=True):
        result = subprocess.run([self.adb, *args], capture_output=True, check=check)
        return result.stdout
    def connect(self):
        if self.ws:
            self.ws.close()
        for _ in range(60):
            pid = self.cmd('shell', 'pidof', PACKAGE, check=False).decode().strip()
            if pid:
                self.cmd('forward', 'tcp:9223', 'localabstract:webview_devtools_remote_' + pid)
                try:
                    pages = json.load(urllib.request.urlopen('http://127.0.0.1:9223/json', timeout=2))
                    page = next(p for p in pages if p.get('type') == 'page')
                    self.ws = websocket.create_connection(page['webSocketDebuggerUrl'], timeout=20, suppress_origin=True)
                    return
                except Exception:
                    pass
            time.sleep(.5)
        raise RuntimeError('WebView debugging endpoint unavailable')
    def cdp(self, method, params=None):
        self.seq += 1
        seq = self.seq
        self.ws.send(json.dumps({'id': seq, 'method': method, 'params': params or {}}))
        while True:
            result = json.loads(self.ws.recv())
            if result.get('id') == seq:
                if 'error' in result: raise RuntimeError(result['error']['message'])
                return result.get('result', {})
    def js(self, expression):
        result = self.cdp('Runtime.evaluate', {'expression': expression, 'returnByValue': True, 'awaitPromise': True})
        if 'exceptionDetails' in result: raise RuntimeError('Page expression failed')
        return result.get('result', {}).get('value')
    def wait(self, expression, timeout=30):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            try:
                value = self.js(expression)
                if value: return value
            except Exception:
                pass
            time.sleep(.3)
        raise AssertionError('Expected page condition did not appear: ' + expression)
    def navigate(self, path):
        self.js('location.href=' + json.dumps('http://127.0.0.1:18765' + path))
        self.wait('location.pathname===' + json.dumps(path))
        time.sleep(.4)
    def check(self, name, condition):
        if not condition: raise AssertionError(name)
        self.results.append(name)
        print('PASS', name, flush=True)
        (self.output/'results.json').write_text(json.dumps(self.results, ensure_ascii=False, indent=2), encoding='utf8')
    def screenshot(self, name):
        (self.output/(name+'.png')).write_bytes(self.cmd('exec-out','screencap','-p'))
    def tap(self, label):
        self.cmd('shell','uiautomator','dump','/sdcard/cc-haha-test-window.xml')
        root = ET.fromstring(self.cmd('exec-out','cat','/sdcard/cc-haha-test-window.xml'))
        for node in root.iter('node'):
            if label in (node.get('text'), node.get('content-desc')):
                x1,y1,x2,y2 = map(int,re.findall(r'\d+',node.get('bounds')))
                self.cmd('shell','input','tap',str((x1+x2)//2),str((y1+y2)//2))
                time.sleep(.5)
                return
        raise AssertionError('Native control missing: '+label)
    def login(self, user, password=PASSWORD):
        self.wait('!!document.querySelector("form[action=\\"/gateway/login\\"]")')
        self.js('(()=>{const f=document.querySelector("form[action=\\"/gateway/login\\"]");f.elements.username.value='
                +json.dumps(user)+';f.elements.password.value='+json.dumps(password)+';f.requestSubmit();})()')
    def run(self):
        self.output.mkdir(parents=True,exist_ok=True)
        subprocess.run([self.adb,'wait-for-device'],check=True,timeout=120)
        boot_deadline=time.monotonic()+120
        while self.cmd('shell','getprop','sys.boot_completed',check=False).strip()!=b'1':
            if time.monotonic()>boot_deadline:raise RuntimeError('Emulator did not boot')
            time.sleep(1)
        self.cmd('reverse','tcp:18765','tcp:18765')
        self.cmd('shell','pm','clear',PACKAGE)
        self.cmd('shell','am','start','-n',PACKAGE+'/com.cchaha.mobile.MainActivity')
        self.connect()
        self.wait('location.pathname==="/gateway/login" && !!document.querySelector("input[name=password]")')
        self.check('匿名启动进入原网桥登录页', True)
        self.screenshot('01-login')
        self.cmd('shell','settings','put','system','accelerometer_rotation','0')
        self.cmd('shell','settings','put','system','user_rotation','1')
        self.wait('innerWidth>innerHeight')
        self.check('横屏保持原登录页面与可用表单',self.js('!!document.querySelector("input[name=password]")'))
        self.screenshot('01-landscape')
        self.cmd('shell','settings','put','system','user_rotation','0')
        self.wait('innerHeight>innerWidth')
        self.cdp('Network.enable')
        self.cdp('Network.emulateNetworkConditions',{'offline':True,'latency':0,'downloadThroughput':-1,'uploadThroughput':-1})
        self.js('location.href="http://127.0.0.1:18765/gateway/devices"')
        time.sleep(2)
        self.screenshot('01-offline')
        self.cdp('Network.emulateNetworkConditions',{'offline':False,'latency':0,'downloadThroughput':-1,'uploadThroughput':-1})
        self.tap('连接失败，点击此处重试。也可从菜单返回管理页。')
        self.wait('location.pathname==="/gateway/login" && !!document.querySelector("input[name=password]")')
        self.check('断网提示与恢复后重试回到登录页',True)
        self.login('alice','incorrect test password 9!')
        self.wait('!document.querySelector("input[name=password]")')
        value=self.cmd('shell','run-as',PACKAGE,'cat','shared_prefs/login-vault.xml',check=False)
        self.check('错误密码不会保存',b'"value"' not in value)
        self.navigate('/gateway/login')
        self.login('alice')
        self.wait('location.pathname==="/gateway/devices" && document.body.textContent.includes("alice")')
        time.sleep(1)
        self.check('真实网桥账号登录与设备列表',self.js('document.querySelectorAll(".device-swipe").length')==5)
        encrypted=self.cmd('shell','run-as',PACKAGE,'cat','shared_prefs/login-vault.xml')
        self.check('保存内容已加密且不含明文账号密码',b'alice' not in encrypted and PASSWORD.encode() not in encrypted and b'name="value"' in encrypted)
        self.screenshot('02-devices-overflow')
        self.cmd('shell','am','force-stop',PACKAGE)
        self.cmd('shell','am','start','-n',PACKAGE+'/com.cchaha.mobile.MainActivity')
        self.connect()
        self.wait('location.pathname==="/gateway/devices" && document.body.textContent.includes("alice")')
        self.check('杀进程后重新打开免登',True)
        self.js('document.querySelector("form[action$=\\"/select\\"]").requestSubmit()')
        self.wait('document.body.dataset.fixture==="cc-haha-stage1-fake-h5"')
        self.check('选择机器经过真实隧道进入H5测试上游',True)
        self.tap('返回设备管理页')
        self.wait('location.pathname==="/gateway/devices"')
        self.check('原生管理页按钮返回设备列表',True)
        self.js('Array.from(document.querySelectorAll("form[action$=\\"/select\\"]"))[1].requestSubmit()')
        self.wait('document.body.dataset.fixture==="cc-haha-stage1-fake-h5"')
        self.check('从管理页切换第二台在线机器',True)
        self.tap('返回设备管理页')
        self.wait('location.pathname==="/gateway/devices"')
        self.cdp('Network.clearBrowserCookies')
        self.navigate('/gateway/devices')
        self.wait('location.pathname==="/gateway/login" && document.querySelector("input[name=password]")?.value.length>0')
        self.check('会话失效后从加密存储自动填入登录表单',self.js('document.querySelector("input[name=username]").value')=='alice')
        self.js('document.querySelector("form[action=\\"/gateway/login\\"]").requestSubmit()')
        self.wait('location.pathname==="/gateway/devices"')
        self.tap('更多操作');self.tap('退出并切换账号');self.tap('退出')
        self.wait('location.pathname==="/gateway/login" && document.querySelector("input[name=password]")?.value===""')
        self.check('原生退出撤销会话并清除填充',True)
        self.login('bob')
        self.wait('location.pathname==="/gateway/devices" && document.body.textContent.includes("bob")')
        self.check('切换账号后只看到第二账号的设备',self.js('document.querySelectorAll(".device-swipe").length')==1 and not self.js('document.body.textContent.includes("Android machine")'))
        self.screenshot('03-account-b')
        self.js('document.querySelector("form[action=\\"/gateway/logout\\"]").requestSubmit()')
        self.wait('location.pathname==="/gateway/login" && document.querySelector("input[name=password]")?.value===""')
        self.check('H5页面退出也清除保存账号',True)
        self.cmd('shell','am','force-stop',PACKAGE)
        self.cmd('shell','am','start','-n',PACKAGE+'/com.cchaha.mobile.MainActivity')
        self.connect()
        self.wait('location.pathname==="/gateway/login" && document.querySelector("input[name=password]")?.value===""')
        self.check('退出后重开不会自动登回旧账号',True)
        self.screenshot('04-signed-out')
        self.ws.close()
        self.cmd('shell','rm','-f','/sdcard/cc-haha-test-window.xml')
        print('Completed',len(self.results),'checks. Real H5 content is a fixture; no production account used.',flush=True)

async def main(args):
    output=Path(args.output).resolve();output.mkdir(parents=True,exist_ok=True)
    gateway=GatewayApp(data_dir=output/'gateway-data')
    upstream=FakeH5Server()
    tunnels=[]
    try:
        for user in ('alice','bob'):
            await gateway.create_user(username=user,password=PASSWORD,must_change_password=False)
        keys=[]
        for i in range(5):
            keys.append(await gateway.create_access_key(owner_username='alice',label=f'Android machine {i+1}'))
        await gateway.create_access_key(owner_username='bob',label='Bob private machine')
        await gateway.start(host='127.0.0.1',port=18765)
        await upstream.start()
        for key in keys[:2]:
            tunnel=TunnelClient(gateway_url=gateway.base_url,access_key=key,upstream_url=upstream.base_url)
            await tunnel.start();await tunnel.wait_until_ready(timeout=15);tunnels.append(tunnel)
        await asyncio.to_thread(Android(args.adb,output).run)
    finally:
        for tunnel in tunnels:await tunnel.stop()
        await upstream.stop()
        await gateway.stop()

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--adb',required=True)
    parser.add_argument('--output',required=True,help='Non-system-drive private test output, not committed')
    asyncio.run(main(parser.parse_args()))
