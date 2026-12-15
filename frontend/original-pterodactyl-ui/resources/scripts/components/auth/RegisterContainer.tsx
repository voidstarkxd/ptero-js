import React, { useEffect, useRef, useState } from 'react';
import { Link, RouteComponentProps } from 'react-router-dom';
import register from '@/api/auth/register';
import LoginFormContainer from '@/components/auth/LoginFormContainer';
import { useStoreState } from 'easy-peasy';
import { Formik, FormikHelpers } from 'formik';
import { object, ref as yupRef, string } from 'yup';
import Field from '@/components/elements/Field';
import tw from 'twin.macro';
import Button from '@/components/elements/Button';
import useFlash from '@/plugins/useFlash';

interface Values {
    email: string;
    username: string;
    first_name: string;
    last_name: string;
    password: string;
    confirm_password: string;
}

declare global {
    interface Window {
        turnstile?: {
            render: (
                container: HTMLElement,
                options: {
                    sitekey: string;
                    theme?: 'light' | 'dark' | 'auto';
                    callback?: (token: string) => void;
                    'expired-callback'?: () => void;
                    'error-callback'?: () => void;
                }
            ) => string;
            reset: (widgetId?: string) => void;
            remove?: (widgetId?: string) => void;
        };
    }
}

const RegisterContainer = ({ history }: RouteComponentProps) => {
    const turnstileContainerRef = useRef<HTMLDivElement>(null);
    const turnstileWidgetIdRef = useRef<string | null>(null);
    const [turnstileToken, setTurnstileToken] = useState('');

    const { clearFlashes, clearAndAddHttpError, addFlash } = useFlash();
    const registrationEnabled = useStoreState((state) => Boolean(state.settings.data?.registration?.enabled));
    const turnstile = useStoreState((state) => state.settings.data?.turnstile);
    const turnstileEnabled = Boolean(turnstile?.enabled && turnstile?.siteKey);

    useEffect(() => {
        clearFlashes();
    }, []);

    useEffect(() => {
        if (!registrationEnabled || !turnstileEnabled || !turnstile?.siteKey) {
            return;
        }

        let cancelled = false;

        const mountWidget = () => {
            if (cancelled || !turnstileContainerRef.current || !window.turnstile) return;
            if (turnstileWidgetIdRef.current) {
                try {
                    window.turnstile.remove?.(turnstileWidgetIdRef.current);
                } catch {
                    // ignore cleanup errors
                }
                turnstileWidgetIdRef.current = null;
            }
            turnstileWidgetIdRef.current = window.turnstile.render(turnstileContainerRef.current, {
                sitekey: turnstile.siteKey,
                theme: 'light',
                callback: (token: string) => setTurnstileToken(token),
                'expired-callback': () => setTurnstileToken(''),
                'error-callback': () => setTurnstileToken(''),
            });
        };

        if (window.turnstile) {
            mountWidget();
        } else {
            const existingScript = document.querySelector<HTMLScriptElement>('script[data-ptero-turnstile="true"]');
            if (existingScript) {
                existingScript.addEventListener('load', mountWidget);
            } else {
                const script = document.createElement('script');
                script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
                script.async = true;
                script.defer = true;
                script.dataset.pteroTurnstile = 'true';
                script.addEventListener('load', mountWidget);
                document.head.appendChild(script);
            }
        }

        return () => {
            cancelled = true;
            if (turnstileWidgetIdRef.current && window.turnstile?.remove) {
                try {
                    window.turnstile.remove(turnstileWidgetIdRef.current);
                } catch {
                    // ignore cleanup errors
                }
                turnstileWidgetIdRef.current = null;
            }
        };
    }, [registrationEnabled, turnstileEnabled, turnstile?.siteKey]);

    if (!registrationEnabled) {
        return (
            <LoginFormContainer title={'Registration Disabled'} css={tw`w-full flex`}>
                <p css={tw`text-sm text-neutral-600`}>
                    Public user registration is currently disabled by the panel administrator.
                </p>
                <div css={tw`mt-6`}>
                    <Button
                        type={'button'}
                        size={'xlarge'}
                        onClick={() => history.push('/auth/login')}
                    >
                        Back to Login
                    </Button>
                </div>
            </LoginFormContainer>
        );
    }

    const onSubmit = (values: Values, { setSubmitting }: FormikHelpers<Values>) => {
        clearFlashes();

        if (turnstileEnabled && !turnstileToken) {
            setSubmitting(false);
            addFlash({
                type: 'error',
                key: 'auth:register',
                message: 'Please complete the Cloudflare Turnstile verification before creating your account.',
            });
            return;
        }

        register({
            email: values.email.trim(),
            username: values.username.trim(),
            first_name: values.first_name.trim(),
            last_name: values.last_name.trim(),
            password: values.password,
            turnstileToken: turnstileEnabled ? turnstileToken : null,
        })
            .then((response) => {
                if (response.complete) {
                    // @ts-expect-error this is valid
                    window.location = response.intended || '/';
                    return;
                }

                history.replace('/auth/login');
            })
            .catch((error) => {
                console.error(error);

                if (turnstileEnabled && window.turnstile && turnstileWidgetIdRef.current) {
                    setTurnstileToken('');
                    try {
                        window.turnstile.reset(turnstileWidgetIdRef.current);
                    } catch {
                        // ignore reset errors
                    }
                }

                setSubmitting(false);
                clearAndAddHttpError({ error });
            });
    };

    return (
        <Formik
            onSubmit={onSubmit}
            initialValues={{
                email: '',
                username: '',
                first_name: '',
                last_name: '',
                password: '',
                confirm_password: '',
            }}
            validationSchema={object().shape({
                email: string()
                    .email('A valid email address must be provided.')
                    .required('An email address must be provided.'),
                username: string()
                    .min(3, 'Username must be at least 3 characters.')
                    .max(32, 'Username cannot exceed 32 characters.')
                    .matches(/^[a-zA-Z0-9_.-]+$/, 'Username may only contain letters, numbers, _, ., and -.')
                    .required('A username must be provided.'),
                first_name: string()
                    .max(64, 'First name cannot exceed 64 characters.')
                    .required('First name is required.'),
                last_name: string()
                    .max(64, 'Last name cannot exceed 64 characters.')
                    .required('Last name is required.'),
                password: string()
                    .min(8, 'Password must be at least 8 characters in length.')
                    .required('Please enter a password for your account.'),
                confirm_password: string()
                    .oneOf([yupRef('password')], 'Passwords do not match.')
                    .required('Please confirm your password.'),
            })}
        >
            {({ isSubmitting }) => (
                <LoginFormContainer title={'Create an Account'} css={tw`w-full flex`}>
                    <Field
                        light
                        type={'email'}
                        label={'Email Address'}
                        name={'email'}
                        disabled={isSubmitting}
                    />
                    <div css={tw`mt-4`}>
                        <Field
                            light
                            type={'text'}
                            label={'Username'}
                            name={'username'}
                            disabled={isSubmitting}
                        />
                    </div>
                    <div css={tw`mt-4 grid grid-cols-1 md:grid-cols-2 gap-4`}>
                        <Field
                            light
                            type={'text'}
                            label={'First Name'}
                            name={'first_name'}
                            disabled={isSubmitting}
                        />
                        <Field
                            light
                            type={'text'}
                            label={'Last Name'}
                            name={'last_name'}
                            disabled={isSubmitting}
                        />
                    </div>
                    <div css={tw`mt-4`}>
                        <Field
                            light
                            type={'password'}
                            label={'Password'}
                            name={'password'}
                            disabled={isSubmitting}
                        />
                    </div>
                    <div css={tw`mt-4`}>
                        <Field
                            light
                            type={'password'}
                            label={'Confirm Password'}
                            name={'confirm_password'}
                            disabled={isSubmitting}
                        />
                    </div>
                    {turnstileEnabled && (
                        <div css={tw`mt-4 flex justify-center`}>
                            <div ref={turnstileContainerRef} />
                        </div>
                    )}
                    <div css={tw`mt-6`}>
                        <Button type={'submit'} size={'xlarge'} isLoading={isSubmitting} disabled={isSubmitting}>
                            Create Account
                        </Button>
                    </div>
                    <div css={tw`mt-6 text-center`}>
                        <Link
                            to={'/auth/login'}
                            css={tw`text-xs text-neutral-500 tracking-wide no-underline uppercase hover:text-neutral-600`}
                        >
                            Already have an account? Login
                        </Link>
                    </div>
                </LoginFormContainer>
            )}
        </Formik>
    );
};

export default RegisterContainer;
