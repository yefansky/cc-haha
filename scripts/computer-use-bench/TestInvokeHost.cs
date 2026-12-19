// Test-only provider. Synchronous completion means the owned receiver has run;
// this is not the product's Windows input-delivery contract.
using System;
using System.Windows.Automation;
using System.Windows.Automation.Provider;
using System.Windows.Forms;

namespace AgentDeskFixtureApp {
    internal sealed class TestInvokeHost : NativeWindow {
        readonly string id; readonly Action callback; IRawElementProviderSimple provider;
        internal TestInvokeHost(string id, Action callback) { this.id=id; this.callback=callback; }
        internal void Hook(Control control) {
            control.HandleCreated += delegate { if(Handle!=IntPtr.Zero) ReleaseHandle(); AssignHandle(control.Handle); provider=null; };
            control.HandleDestroyed += delegate { if(Handle!=IntPtr.Zero) ReleaseHandle(); provider=null; };
            if(control.IsHandleCreated){AssignHandle(control.Handle);}
        }
        protected override void WndProc(ref Message message) {
            if(message.Msg==0x003D && message.LParam==new IntPtr(-25)) {
                if(provider==null) provider=new Provider(id, callback, message.HWnd);
                message.Result=AutomationInteropProvider.ReturnRawElementProvider(message.HWnd,message.WParam,message.LParam,provider); return;
            }
            base.WndProc(ref message);
        }
        sealed class Provider : IRawElementProviderSimple,IInvokeProvider {
            readonly string id; readonly Action callback; readonly IntPtr handle;
            internal Provider(string id,Action callback,IntPtr handle){this.id=id;this.callback=callback;this.handle=handle;}
            public ProviderOptions ProviderOptions {get{return ProviderOptions.ServerSideProvider;}}
            public object GetPatternProvider(int patternId){return patternId==InvokePatternIdentifiers.Pattern.Id ? this : null;}
            public object GetPropertyValue(int propertyId){
                if(propertyId==AutomationElementIdentifiers.ControlTypeProperty.Id)return 50000;
                if(propertyId==AutomationElementIdentifiers.AutomationIdProperty.Id)return id;
                if(propertyId==AutomationElementIdentifiers.IsInvokePatternAvailableProperty.Id)return true;
                return null;
            }
            public void Invoke(){
                Control owner=Control.FromHandle(handle);
                if(owner==null || owner.IsDisposed || !owner.Enabled || !owner.Visible) throw new InvalidOperationException("Owned test target unavailable");
                if(owner.InvokeRequired) owner.Invoke((MethodInvoker)delegate{callback();}); else callback();
            }
            public IRawElementProviderSimple HostRawElementProvider {get{return AutomationInteropProvider.HostProviderFromHandle(handle);}}
        }
    }
}
