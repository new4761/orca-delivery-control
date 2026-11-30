"""Optional rendered fixture gate with mock Orca storage; no live Orca or network.

Run with Python Playwright installed and a compatible Chromium. This is not a
replacement for the native Orca/real browser-storage gate in browser.mjs.
"""
import asyncio
import json
import os
import pathlib
import subprocess
import sys
import tempfile

from playwright.async_api import async_playwright

root = pathlib.Path(__file__).resolve().parents[1]
art = root / ".artifacts/screenshots"
art.mkdir(parents=True, exist_ok=True)
panel_html = (root / "panel/index.html").read_text()
bridge = '<script>window.orca={storage:{get:async key=>window.mockGet(key),set:async (key,value)=>window.mockSet(key,value)}};</script>'
mock_html = panel_html.replace('<script id="defaults"',bridge+'<script id="defaults"',1)

def cli(*args):
    result = subprocess.run([os.environ.get("DELIVERY_TEST_PYTHON",sys.executable),
        "-B","-m","delivery_control","--state",str(state),*args],
        cwd=root,capture_output=True,text=True,timeout=15,check=True)
    return json.loads(result.stdout)

async def setup_storage(context):
    storage = {}
    await context.expose_binding("mockGet", lambda source,key: storage.get(key))
    await context.expose_binding("mockSet", lambda source,key,value: storage.__setitem__(key,value))
    return storage

async def browser_test():
    async with async_playwright() as p:
        browser=await p.chromium.launch(headless=True, **({"executable_path":os.environ["DELIVERY_CHROME"]} if os.environ.get("DELIVERY_CHROME") else {}))
        try:
            # All original view sizes and color schemes, check overflow and errors.
            for width in [360,500]:
                for scheme in ['light','dark']:
                    context=await browser.new_context(viewport={'width':width,'height':850},color_scheme=scheme)
                    storage=await setup_storage(context)
                    page=await context.new_page()
                    errors=[]; network=[]
                    page.on('pageerror',lambda e:errors.append(str(e)))
                    page.on('request',lambda r:network.append(r.url) if r.url.startswith(('http:','https:')) else None)
                    await page.set_content(mock_html)
                    for tab in ['Overview','Failover','Providers','History']:
                        await page.get_by_role('navigation').get_by_role('button',name=tab,exact=True).click()
                        assert await page.evaluate('document.documentElement.scrollWidth <= innerWidth'), (width,scheme,tab)
                    await page.get_by_role('navigation').get_by_role('button',name='Failover',exact=True).click()
                    await page.get_by_role('button',name='New preset').wait_for()
                    assert not errors,errors
                    assert not network,network
                    await context.close()
            context=await browser.new_context(viewport={'width':360,'height':850},color_scheme='dark')
            storage=await setup_storage(context)
            page=await context.new_page()
            errors=[]; network=[]
            page.on('pageerror',lambda e:errors.append(str(e)))
            page.on('request',lambda r:network.append(r.url) if r.url.startswith(('http:','https:')) else None)
            await page.set_content(mock_html)
            async def import_status(data):
                await page.get_by_role('navigation').get_by_role('button',name='Overview',exact=True).click()
                await page.get_by_role('button',name='Import status',exact=True).click()
                await page.get_by_label('Snapshot JSON').fill(json.dumps(data))
                await page.get_by_role('button',name='Read snapshot').click()
                await page.get_by_text('Disconnected',exact=False).wait_for()
                await page.get_by_role('navigation').get_by_role('button',name='Failover',exact=True).click()
            await import_status(snap)
            # Save existing legacy draft first, verify storage remains unchanged.
            await page.get_by_role('button',name='Move Sol 6.2 up').click()
            await page.get_by_role('button',name='Save draft',exact=True).click()
            await page.get_by_role('status').get_by_text('Policy draft saved locally.').wait_for()
            legacy_before=json.dumps(storage.get("delivery-control-draft-v1"),sort_keys=True)
            async def create(name):
                await page.get_by_role('button',name='New preset',exact=True).click()
                await page.get_by_label('Preset name').fill(name)
                await page.get_by_role('dialog').get_by_role('button',name='Create preset',exact=True).click()
                await page.get_by_role('status').get_by_text('Named preset saved',exact=False).wait_for()
                return await page.get_by_label('Preset editor').input_value()
            planning=await create("Planning / Sol first")
            # Create a second preset, change worker order, save a new version.
            implementation=await create("Build / Muse first")
            await page.get_by_role('button',name='Worker',exact=True).click()
            await page.get_by_role('button',name='Move Muse Spark 1.3 up').click()
            await page.get_by_role('button',name='Save preset version').click()
            await page.get_by_role('status').get_by_text('Preset version saved.',exact=False).wait_for()
            assert json.dumps(storage.get("delivery-control-draft-v1"),sort_keys=True)==legacy_before
            await page.get_by_role('button',name='Sessions',exact=True).click()
            async def assign(task,preset):
                await page.get_by_label('Fixture session').select_option(task)
                await page.get_by_label('Assign preset').select_option(preset)
                await page.get_by_role('button',name='Save assignment',exact=True).click()
                await page.get_by_role('status').get_by_text('Assignment saved locally.',exact=False).wait_for()
                await page.get_by_role('button',name='Export assignment JSON').click()
                bundle=json.loads(await page.get_by_role('dialog').locator('textarea').input_value())
                await page.get_by_role('dialog').get_by_role('button',name='Done').click()
                path=state/(task.replace(':','-')+'.json')
                path.write_text(json.dumps(bundle))
                return bundle,cli('preset-apply',str(path))
            leader_task='preset-demo-slice:leader'
            worker_task='preset-demo-slice:worker'
            leader_bundle,leader_receipt=await assign(leader_task,planning)
            worker_bundle,worker_receipt=await assign(worker_task,implementation)
            assert leader_bundle['preset']['version']==1 and worker_bundle['preset']['version']==2
            # Persistence in UI and real ledger; exact exported bundles applied before launch.
            await page.close()
            page=await context.new_page()
            page.on('pageerror',lambda e:errors.append(str(e)))
            page.on('request',lambda r:network.append(r.url) if r.url.startswith(('http:','https:')) else None)
            await page.set_content(mock_html)
            await page.get_by_role('navigation').get_by_role('button',name='Failover',exact=True).click()
            await page.get_by_label('Preset editor').select_option(implementation,timeout=5000)
            assert await page.get_by_role('button',name='Worker',exact=True).count()==1
            await page.get_by_role('button',name='Worker',exact=True).click()
            assert await page.locator('.rank .model').first.text_content()=="Muse Spark 1.3"
            await page.get_by_role('button',name='Sessions',exact=True).click()
            await page.get_by_label('Fixture session').select_option(worker_task)
            await page.get_by_role('button',name='Export assignment JSON').wait_for()
            # Get actual dispatch receipts from fresh CLI process per launch.
            ld=cli('fixture-launch','--task',leader_task)
            wd=cli('fixture-launch','--task',worker_task)
            assert ld['dispatch']['model']=="Sol 6.2",ld
            assert wd['dispatch']['model']=="Muse Spark 1.3",wd
            updated=cli('status','--json')
            await import_status(updated)
            await page.get_by_label('Fixture session').select_option(worker_task)
            assert not await page.get_by_label('Assign preset').is_enabled()
            assert not await page.get_by_role('button',name='Save assignment',exact=True).is_enabled()
            assert await page.get_by_text('Pinned for this session',exact=True).count()==1
            assert await page.get_by_text('Fixture verified',exact=True).count()==2
            assert json.dumps(storage.get("delivery-control-draft-v1"),sort_keys=True)==legacy_before
            assert not errors,errors
            assert not network,network
            await page.screenshot(path=str(art/'sessions-360-dark.png'),full_page=True)
            await page.get_by_role('button',name='Presets',exact=True).click()
            await page.screenshot(path=str(art/'presets-360-dark.png'),full_page=True)
            await page.get_by_role('button',name='Sessions',exact=True).click()
            await page.set_viewport_size({'width':500,'height':900})
            await page.screenshot(path=str(art/'sessions-500-dark.png'),full_page=True)
            await page.get_by_role('navigation').get_by_role('button',name='Overview',exact=True).click()
            await page.screenshot(path=str(art/'preset-overview-500-dark.png'),full_page=True)
            print("PASS: four views at 360/500 light/dark; create/edit/assign/export/reload/launch/readback/lock; no page errors/network")
            print("Fixture dispatch",ld["dispatch"]["model"],ld["dispatch"]["policy_revision"],wd["dispatch"]["model"],wd["dispatch"]["policy_revision"])
            return {"leader":ld['dispatch'],"worker":wd['dispatch'],"leader_bundle":leader_bundle,"worker_bundle":worker_bundle}
        finally:
            await browser.close()

if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as folder:
        state = pathlib.Path(folder)
        snap = cli("prepare-demo")
        asyncio.run(browser_test())
